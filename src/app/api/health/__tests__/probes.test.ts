import { afterEach, expect, it, vi } from "vitest"
import { GET as live } from "../live/route"
import { GET as ready } from "../ready/route"
import { isPublicPath } from "@/lib/middleware-auth"
const query = vi.hoisted(() => vi.fn())
vi.mock("@/lib/prisma", () => ({ prisma: { $queryRaw: query } }))
afterEach(() => { vi.unstubAllEnvs(); vi.useRealTimers() })

it("allows probes without a session and never touches dependencies for liveness", async () => {
  expect((await live()).status).toBe(200)
  expect(query).not.toHaveBeenCalled()
  expect(isPublicPath("/api/health/live")).toBe(true)
  expect(isPublicPath("/api/health/ready")).toBe(true)
  expect(isPublicPath("/api/health/private")).toBe(false)
})
it("checks Postgres and fails closed without leaking errors", async () => {
  vi.stubEnv("REDIS_URL", "")
  query.mockResolvedValueOnce([]).mockRejectedValueOnce(new Error("secret"))
  expect((await ready()).status).toBe(200)
  const res = await ready()
  expect(res.status).toBe(503)
  expect(await res.text()).not.toContain("secret")
})
it("returns within two seconds if a dependency hangs", async () => {
  vi.stubEnv("REDIS_URL", "")
  vi.useFakeTimers()
  query.mockReturnValueOnce(new Promise(() => {}))
  const result = ready()
  await vi.advanceTimersByTimeAsync(2000)
  expect((await result).status).toBe(503)
})
