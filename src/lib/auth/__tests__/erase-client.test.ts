import { afterEach, expect, it, vi } from "vitest"
import { requestAccountErasure } from "../erase-client"

afterEach(() => vi.unstubAllGlobals())

it.each([
  [204, null, "erased", ""],
  [202, { cleanupPending: true }, "erased", "后台清理"],
  [202, { signOutPending: true }, "erased", "服务器会话已移除"],
  [409, { code: "PaymentReviewPending", retryAt: "2032-11-10T06:00:00Z" }, "blocked", "2032"],
  [409, { code: "PaymentReviewPending", retryAt: "untrusted" }, "blocked", "人工核对"],
  [409, { code: "AccountInUse" }, "blocked", "活跃任务"],
  [401, null, "expired", "登录状态"],
  [503, null, "unknown", "尚未确认"],
  [200, null, "unknown", "尚未确认"],
  [0, null, "unknown", "尚未确认"],
] as const)("classifies account erasure response %i without replay %#", async (status, body, expected, hint) => {
  const submit = vi.fn(async () => {
    if (!status) throw new Error("fixture timeout")
    return body ? Response.json({ ...body, error: "untrusted" }, { status }) : new Response(null, { status })
  })
  vi.stubGlobal("fetch", submit)
  const result = await requestAccountErasure()
  expect(result.status).toBe(expected)
  expect(result.message).toContain(hint)
  expect(result.message).not.toMatch(/untrusted|Invalid Date/)
  expect(submit).toHaveBeenCalledExactlyOnceWith(expect.stringMatching(/\/api\/account$/), expect.objectContaining({
    method: "DELETE", headers: { "X-Confirm-Erasure": "delete" }, redirect: "error",
  }))
})
