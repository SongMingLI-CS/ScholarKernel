import { randomUUID } from "node:crypto"
import { afterEach, describe, expect, it, vi } from "vitest"
import {
  closeRateLimiter, enforceRateLimit, InMemorySlidingWindowRateLimiter,
  RedisSlidingWindowRateLimiter, resolveClientIp,
} from "@/lib/rate-limit"

function request(forwarded: string) {
  return new Request("https://test.invalid/", {
    headers: { "x-forwarded-for": forwarded, "x-real-ip": "203.0.113.20" },
  })
}

afterEach(() => {
  closeRateLimiter()
  vi.unstubAllEnvs()
})

describe("trusted proxy addresses", () => {
  it.each(["0", "-1", "1x", "1.2", "33", ""])("ignores untrusted input (%s)", hops => {
    vi.stubEnv("TRUSTED_PROXY_HOPS", hops)
    expect(resolveClientIp(request("203.0.113.4"))).toBe("unknown")
  })

  it("ignores arbitrary prefixes and validates the entire trusted suffix", () => {
    vi.stubEnv("TRUSTED_PROXY_HOPS", "2")
    expect(resolveClientIp(request("spoofed, 2001:0db8::1, ::1"))).toBe("2001:db8::1")
    expect(resolveClientIp(request("::ffff:192.0.2.1, ::1"))).toBe("192.0.2.1")
    expect(resolveClientIp(request("192.0.2.1, bad"))).toBe("unknown")
    expect(resolveClientIp(request("192.0.2.1"))).toBe("unknown")
  })
})

describe("sliding quotas", () => {
  it("expires requests individually, rejects new buckets at capacity and prunes expired keys", () => {
    const limiter = new InMemorySlidingWindowRateLimiter(2)
    expect(limiter.consume(["a", "b"], 2, 1).allowed).toBe(true)
    expect(limiter.consume(["c"], 2, 2).allowed).toBe(false)
    expect(limiter.consume(["a"], 2, 30_000).allowed).toBe(true)
    expect(limiter.consume(["a", "b"], 2, 59_999).retryAfterMs).toBe(2)
    expect(limiter.consume(["b"], 2, 60_000).allowed).toBe(true)
    expect(limiter.consume(["a"], 2, 60_001).remaining).toBe(0)
    expect(limiter.consume(["c", "d"], 2, 130_000).allowed).toBe(true)
  })

  it("applies user, organization and IP quotas independently and returns standard headers", async () => {
    vi.stubEnv("TRUSTED_PROXY_HOPS", "1")
    vi.stubEnv("REDIS_URL", "")
    vi.stubEnv("AGENT_RATE_LIMIT_PER_MIN", "1")
    const check = (id: string, ip: string, org: string) =>
      enforceRateLimit(request(ip), "agent", { userId: id, orgId: org })
    expect(await check("a", "192.0.2.1", "x")).toBeNull()
    for (const response of [
      await check("a", "192.0.2.2", "y"),
      await check("b", "spoof, 192.0.2.1", "y"),
      await check("b", "192.0.2.2", "x"),
    ]) {
      expect(response?.status).toBe(429)
      expect(response?.headers.get("X-RateLimit-Limit")).toBe("1")
      expect(response?.headers.get("X-RateLimit-Remaining")).toBe("0")
      expect(Number(response?.headers.get("Retry-After"))).toBeGreaterThan(0)
    }
    expect(await check("b", "192.0.2.2", "y")).toBeNull()
  })

  it("normalizes email and separates route groups", async () => {
    vi.stubEnv("REDIS_URL", "")
    vi.stubEnv("TRUSTED_PROXY_HOPS", "1")
    vi.stubEnv("REGISTER_RATE_LIMIT_PER_MIN", "1")
    expect(await enforceRateLimit(request("192.0.2.1"), "register", { email: " A@example.COM " })).toBeNull()
    expect((await enforceRateLimit(request("192.0.2.2"), "register", { email: "a@example.com" }))?.status).toBe(429)
    expect(await enforceRateLimit(request("192.0.2.1"), "login", { email: "a@example.com" })).toBeNull()
  })

  it("degrades promptly on disconnect, with a single warning and a bounded local budget", async () => {
    const warn = vi.spyOn(console, "warn").mockImplementation(() => {})
    const limiter = new RedisSlidingWindowRateLimiter("redis://127.0.0.1:1")
    try {
      expect((await limiter.consume(["key"], 1)).allowed).toBe(true)
      expect((await limiter.consume(["key"], 1)).allowed).toBe(false)
      expect(warn).toHaveBeenCalledTimes(1)
    } finally {
      limiter.close()
    }
  }, 1500)

  it.each(["", "redis://127.0.0.1:1"])("never grants per-process quota during production Redis outages (%s)", async url => {
    vi.stubEnv("NODE_ENV", "production")
    vi.stubEnv("REDIS_URL", url)
    const warn = vi.spyOn(console, "warn").mockImplementation(() => {})
    const clients = [new RedisSlidingWindowRateLimiter(url), new RedisSlidingWindowRateLimiter(url)]
    try {
      for (const client of clients) {
        for (let i = 0; i < 2; i++) {
          expect(await client.consume(["shared"], 42)).toMatchObject({ allowed: false, unavailable: true })
        }
      }
      const response = await enforceRateLimit(request("192.0.2.1"), "checkout")
      expect(response?.status).toBe(503)
      expect(response?.headers.get("Retry-After")).toBe("5")
      expect(await response?.text()).not.toContain("redis://")
    } finally {
      warn.mockRestore()
      clients.forEach(client => client.close())
    }
  }, 3000)

  it("can require globally consistent limits in staging too", async () => {
    vi.stubEnv("RATE_LIMIT_REQUIRE_REDIS", "1")
    vi.stubEnv("REDIS_URL", "")
    expect((await enforceRateLimit(request("192.0.2.1"), "agent"))?.status).toBe(503)
  })

  it.runIf(process.env.SCHOLAR_TEST_REDIS_URL)("shares a budget atomically between independent Redis connections", async () => {
    const clients = [0, 1].map(() => new RedisSlidingWindowRateLimiter(process.env.SCHOLAR_TEST_REDIS_URL))
    const key = randomUUID()
    try {
      const decisions = await Promise.all(Array.from({ length: 40 }, (_, i) =>
        clients[i % 2].consume([key, key + ":" + i], 5)))
      expect(decisions.filter(d => d.allowed)).toHaveLength(5)
      expect(decisions.filter(d => !d.allowed).every(d => d.retryAfterMs > 0)).toBe(true)
    } finally {
      clients.forEach(c => c.close())
    }
  })
})
