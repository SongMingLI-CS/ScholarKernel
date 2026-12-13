import { expect, it, vi } from "vitest"
import { GET } from "@/app/api/proxy/[provider]/[...path]/route"
import { closeRateLimiter } from "@/lib/rate-limit"

vi.mock("@/lib/auth-user", () => ({ resolveUserIdFromRequest: async () => "authenticated-user" }))
vi.mock("@/lib/session-auth", () => ({ isAuthEnabled: () => true }))

it("limits a session across changing proxy addresses before the upstream request", async () => {
  vi.stubEnv("TRUSTED_PROXY_HOPS", "1")
  vi.stubEnv("REDIS_URL", "")
  vi.stubEnv("PROXY_RATE_LIMIT_PER_MIN", "1")
  const upstream = vi.fn(async () => new Response(null))
  vi.stubGlobal("fetch", upstream)
  const get = (ip: string) => GET(new Request("https://app.test/api/proxy/openai/v1", {
    headers: { "x-forwarded-for": ip },
  }), { params: Promise.resolve({ provider: "openai", path: ["v1"] }) })
  try {
    expect((await get("192.0.2.1")).status).toBe(200)
    const rejected = await get("192.0.2.2")
    expect(rejected.status).toBe(429)
    expect(rejected.headers.get("X-RateLimit-Remaining")).toBe("0")
    expect(upstream).toHaveBeenCalledTimes(1)
  } finally {
    vi.unstubAllGlobals()
    vi.unstubAllEnvs()
    closeRateLimiter()
  }
})
