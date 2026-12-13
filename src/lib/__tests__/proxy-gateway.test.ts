import { afterEach, beforeEach, describe, expect, it } from "vitest"

import {
  checkProxyAuth,
  isKnownProxyProvider,
  resolveProxyUpstreamUrl,
} from "@/lib/proxy-gateway"

// NODE_ENV 在 @types/node 中是只读属性，测试里用显式断言写入
function setNodeEnv(value: string) {
  ;(process.env as Record<string, string | undefined>).NODE_ENV = value
}

describe("proxy-gateway", () => {
  const envSnapshot = { ...process.env }

  beforeEach(() => {
    process.env = { ...envSnapshot }
    delete process.env.PROXY_ACCESS_TOKEN
    setNodeEnv("development")
  })

  afterEach(() => {
    process.env = { ...envSnapshot }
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

  it("allows proxy in production when PROXY_ACCESS_TOKEN is unset (direct fallback)", async () => {
    setNodeEnv("production")
    const req = new Request("http://localhost/api/proxy/openai/v1/models")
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
})
