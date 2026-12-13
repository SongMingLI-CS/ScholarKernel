import { afterEach, beforeEach, expect, it, vi } from "vitest"
import { NextRequest } from "next/server"
import { isAuthEnabledInMiddleware, isProtectedApiPath } from "@/lib/middleware-auth"
import { isAuthEnabled } from "@/lib/session-auth"

const stub = vi.hoisted(() => ({
  signIn: vi.fn(), limited: vi.fn(), register: vi.fn(), native: vi.fn(),
}))
vi.mock("@/auth", () => ({ signIn: stub.signIn, handlers: { POST: stub.native } }))
vi.mock("next-auth", () => ({ AuthError: class extends Error {} }))
vi.mock("@/lib/auth/credentials", () => ({ registerPasswordUser: stub.register }))
vi.mock("@/lib/rate-limit", () => ({ enforceRateLimit: stub.limited }))

beforeEach(() => {
  for (const key of ["AUTH_PASSWORD","AUTH_SINGLE_USER","GITHUB_ID","GOOGLE_ID","OIDC_ISSUER","SCHOLAR_HOSTED_MODE"]) {
    vi.stubEnv(key, undefined)
  }
  vi.clearAllMocks()
})
afterEach(() => vi.unstubAllEnvs())

const password = "bowl-of-pears9"
function jsonReq(data: unknown) {
  return new Request("https://example.test/api/auth/login", {
    method: "POST", body: JSON.stringify(data), headers: { "Content-Type": "application/json" },
  })
}

it("enables the same auth mode in middleware and handlers and keeps readiness public", () => {
  expect(isAuthEnabled()).toBe(false)
  vi.stubEnv("AUTH_SINGLE_USER", "0")
  expect(isAuthEnabledInMiddleware()).toBe(true)
  expect(isAuthEnabled()).toBe(true)
  expect(isProtectedApiPath("/api/health/ready")).toBe(false)
  expect(isProtectedApiPath("/api/health/live")).toBe(false)
  expect(isProtectedApiPath("/api/health/live/extra")).toBe(true)
})

it("registers normalized emails, preserves passwords, rejects bad passwords and limits before hashing", async () => {
  const { POST } = await import("../register/route")
  vi.stubEnv("SCHOLAR_HOSTED_MODE", "1")
  for (const data of [{email: "foo", password}, {email:"a@b.io",password:"short9"}, {email:"a@b.io",password:"a".repeat(15)}, {email:"a@b.io",password:"1a" + "汉".repeat(24)}]) {
    expect((await POST(jsonReq(data))).status).toBe(400)
  }
  expect(stub.register).not.toHaveBeenCalled()
  const body = {email:" A@B.IO ", password}
  const created = await POST(jsonReq(body))
  expect(created.status).toBe(202)
  expect(await created.json()).toEqual({ok:true})
  expect(stub.register).toHaveBeenCalledWith("a@b.io",password)
  stub.limited.mockResolvedValueOnce(new Response(null, {status:429}))
  expect((await POST(jsonReq(body))).status).toBe(429)
  expect(stub.register).toHaveBeenCalledTimes(1)
})

it("accepts password only for the original administrator and disables public registration", async () => {
  const { POST } = await import("../login/route")
  vi.stubEnv("AUTH_PASSWORD","admin")
  vi.stubEnv("SCHOLAR_HOSTED_MODE","1")
  expect((await POST(jsonReq({password}))).status).toBe(200)
  expect(stub.signIn).toHaveBeenCalledWith("credentials", {password,redirect:false})
  const { POST: register } = await import("../register/route")
  expect((await register(jsonReq({email:"user@example.org",password}))).status).toBe(404)
  expect(stub.register).not.toHaveBeenCalled()
  vi.stubEnv("AUTH_SINGLE_USER","0")
  expect((await POST(jsonReq({email:" User@Example.org ", password}))).status).toBe(200)
  expect(stub.signIn).toHaveBeenLastCalledWith("credentials", {email:"user@example.org",password,redirect:false})
})

it("charges the same normalized email for native form/JSON callbacks and custom login", async () => {
  vi.stubEnv("AUTH_SINGLE_USER","0")
  const { POST: native } = await import("../[...nextauth]/route")
  const { POST } = await import("../login/route")
  const limited = new Response(null, {status:429})
  const data = {email:" A@B.IO ",password}
  for (const body of [new URLSearchParams(data), JSON.stringify(data)]) {
    const req = new NextRequest("https://example.test/scholar/api/auth/callback/credentials/", {
      body, method: "POST", headers: typeof body === "string" ? {"Content-Type":"application/json"} : {},
    })
    stub.limited.mockResolvedValueOnce(limited)
    expect(await native(req)).toBe(limited)
    expect(stub.limited).toHaveBeenLastCalledWith(req,"login",{email:"a@b.io"})
  }
  const req = jsonReq(data)
  stub.limited.mockResolvedValueOnce(limited)
  expect(await POST(req)).toBe(limited)
  expect(stub.limited).toHaveBeenLastCalledWith(req,"login",{email:"a@b.io"})
  expect(stub.signIn).not.toHaveBeenCalled()
  expect(stub.native).not.toHaveBeenCalled()
})
