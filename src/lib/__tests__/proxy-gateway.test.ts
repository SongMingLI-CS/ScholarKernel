import { afterEach, beforeEach, describe, expect, it, vi } from "vitest"

const { auth } = vi.hoisted(() => ({ auth: vi.fn() }))

// Auth.js requires the Next.js request context; keep our session and proxy checks real.
vi.mock("@/auth", () => ({ auth }))

import {
  checkProxyAuth,
  checkRateLimit,
  isKnownProxyProvider,
  resolveProxyUpstreamUrl,
  resetProxyRateLimitsForTests,
} from "@/lib/proxy-gateway"

describe("proxy-gateway", () => {
  const envSnapshot = { ...process.env }

  beforeEach(() => {
    auth.mockReset().mockResolvedValue(null)
    resetProxyRateLimitsForTests()
    process.env = { ...envSnapshot }
    delete process.env.PROXY_ACCESS_TOKEN
    delete process.env.PROXY_RATE_LIMIT_PER_MIN
    delete process.env.AUTH_PASSWORD
    delete process.env.GITHUB_ID
    delete process.env.GITHUB_SECRET
    vi.stubEnv("NODE_ENV", "development")
  })

  afterEach(() => {
    vi.unstubAllEnvs()
    process.env = { ...envSnapshot }
    resetProxyRateLimitsForTests()
  })

  it("allows dev requests when PROXY_ACCESS_TOKEN is unset", async () => {
    const req = new Request("http://localhost/api/proxy/openai/v1/models")
    await expect(checkProxyAuth(req)).resolves.toEqual({ ok: true })
  })

  it("requires bearer token when PROXY_ACCESS_TOKEN is set", async () => {
    process.env.PROXY_ACCESS_TOKEN = "secret-proxy-token"
    const unauth = new Request("http://localhost/api/proxy/openai/v1/models")
    await expect(checkProxyAuth(unauth)).resolves.toEqual({ ok: false, status: 401, message: "Unauthorized proxy access" })

    const authed = new Request("http://localhost/api/proxy/openai/v1/models", {
      headers: { Authorization: "Bearer secret-proxy-token" },
    })
    await expect(checkProxyAuth(authed)).resolves.toEqual({ ok: true })
  })

  it("requires configured authentication in production", async () => {
    vi.stubEnv("NODE_ENV", "production")
    const req = new Request("http://localhost/api/proxy/openai/v1/models")
    await expect(checkProxyAuth(req)).resolves.toEqual({ ok: false, status: 401, message: "Proxy authentication is not configured" })
  })

  it("allows an authenticated production session without a proxy token", async () => {
    vi.stubEnv("NODE_ENV", "production")
    auth.mockResolvedValueOnce({ user: { id: "user-test" } })
    const req = new Request("http://localhost/api/proxy/openai/v1/models")
    await expect(checkProxyAuth(req)).resolves.toEqual({ ok: true })
  })

  it("rejects a production session without a user id", async () => {
    vi.stubEnv("NODE_ENV", "production")
    auth.mockResolvedValueOnce({ user: { name: "Anonymous" } })
    const req = new Request("http://localhost/api/proxy/openai/v1/models")
    await expect(checkProxyAuth(req)).resolves.toEqual({ ok: false, status: 401, message: "Proxy authentication is not configured" })
  })

  it("accepts the configured proxy token in production without a session", async () => {
    vi.stubEnv("NODE_ENV", "production")
    process.env.PROXY_ACCESS_TOKEN = "secret-proxy-token"
    const req = new Request("http://localhost/api/proxy/openai/v1/models", {
      headers: { Authorization: "Bearer secret-proxy-token" },
    })
    await expect(checkProxyAuth(req)).resolves.toEqual({ ok: true })
  })

  it("maps known providers to upstream URLs", () => {
    expect(isKnownProxyProvider("openai")).toBe(true)
    expect(resolveProxyUpstreamUrl("deepseek", ["v1", "chat", "completions"])).toBe(
      "https://api.deepseek.com/v1/chat/completions"
    )
    expect(resolveProxyUpstreamUrl("tavily", ["search"])).toBe("https://api.tavily.com/search")
    expect(isKnownProxyProvider("unknown")).toBe(false)
  })

  it("rate limits by client IP", () => {
    process.env.PROXY_RATE_LIMIT_PER_MIN = "2"
    expect(checkRateLimit("1.2.3.4")).toEqual({ ok: true })
    expect(checkRateLimit("1.2.3.4")).toEqual({ ok: true })
    expect(checkRateLimit("1.2.3.4")).toEqual({ ok: false, status: 429, message: "Rate limit exceeded" })
    expect(checkRateLimit("5.6.7.8")).toEqual({ ok: true })
  })
})
