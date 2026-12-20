import { createHash, randomUUID } from "node:crypto"
import { isIP } from "node:net"
import Redis from "ioredis"

const defaults = { proxy: 60, agent: 180, library: 60, parse: 15, checkout: 10, register: 5, login: 10 }
type Scope = keyof typeof defaults
type Identity = { userId?: string | null; email?: string | null; orgId?: string | null }
const WINDOW_MS = 60_000
const REDIS_TIMEOUT_MS = 200

function canonicalIp(value: string) {
  if (isIP(value) === 4) return value
  if (value.includes("%") || isIP(value) !== 6) return null
  const ip = new URL("http://[" + value + "]").hostname.slice(1, -1)
  const mapped = ip.match(/^::ffff:([a-f0-9]+):([a-f0-9]+)$/)
  if (!mapped) return ip
  const high = parseInt(mapped[1], 16)
  const low = parseInt(mapped[2], 16)
  return [high >> 8, high & 255, low >> 8, low & 255].join(".")
}

export function resolveClientIp(req: Request) {
  const raw = process.env.TRUSTED_PROXY_HOPS?.trim() ?? ""
  const hops = Number(raw)
  if (!/^[1-9]\d*$/.test(raw) || hops > 32) return "unknown"
  const chain = req.headers.get("x-forwarded-for")?.split(",")
  if (!chain || chain.length < hops) return "unknown"
  const trusted = chain.slice(-hops).map(part => canonicalIp(part.trim()))
  return trusted.includes(null) ? "unknown" : trusted[0]!
}

function decision(remaining: number, retryAfterMs: number) {
  return { allowed: retryAfterMs === 0, remaining: Math.max(0, remaining), retryAfterMs }
}

export class InMemorySlidingWindowRateLimiter {
  private readonly buckets = new Map<string, number[]>()
  constructor(private readonly capacity = 10_000) {}

  consume(keys: string[], limit: number, now = Date.now()) {
    const cutoff = now - WINDOW_MS
    // Reinsert on every successful hit, so the oldest last-use is first.
    for (const [key, times] of this.buckets) {
      if (times[times.length - 1] > cutoff) break
      this.buckets.delete(key)
    }
    let remaining = limit
    let retry = 0
    let additions = 0
    const windows = keys.map(key => {
      const times = this.buckets.get(key) ?? []
      if (!times.length) additions++
      while (times.length && times[0] <= cutoff) times.shift()
      remaining = Math.min(remaining, limit - times.length)
      if (times.length >= limit) retry = Math.max(retry, times[times.length - limit] - cutoff)
      return times
    })
    if (retry) return decision(0, retry)
    // Never reset a live counter under high cardinality.
    if (this.buckets.size + additions > this.capacity) {
      const oldest = this.buckets.values().next().value
      return decision(0, oldest ? oldest[oldest.length - 1] - cutoff : WINDOW_MS)
    }
    keys.forEach((key, index) => {
      windows[index].push(now)
      this.buckets.delete(key)
      this.buckets.set(key, windows[index])
    })
    return decision(remaining - 1, 0)
  }
}

const CONSUME = `
local now = redis.call('TIME')
local ms = now[1] * 1000 + math.floor(now[2] / 1000)
local window, limit = tonumber(ARGV[1]), tonumber(ARGV[2])
local remaining, retry = limit, 0
for _, key in ipairs(KEYS) do
  redis.call('ZREMRANGEBYSCORE', key, '-inf', ms - window)
  local count = redis.call('ZCARD', key)
  remaining = math.min(remaining, limit - count)
  if count >= limit then
    local oldest = redis.call('ZRANGE', key, count-limit, count-limit, 'WITHSCORES')
    retry = math.max(retry, tonumber(oldest[2]) + window - ms)
  end
end
if retry > 0 then return {0, retry} end
for _, key in ipairs(KEYS) do
  redis.call('ZADD', key, ms, ARGV[3])
  redis.call('PEXPIRE', key, window)
end
return {remaining - 1, 0}
`

function requireGlobalQuota() {
  return process.env.NODE_ENV === "production" || process.env.RATE_LIMIT_REQUIRE_REDIS === "1"
}

export class RedisSlidingWindowRateLimiter {
  private readonly fallback = new InMemorySlidingWindowRateLimiter()
  private redis?: Redis
  private connecting?: Promise<void>
  private retryAt = 0
  private warnAt = 0
  constructor(private readonly url?: string) {}

  private warn() {
    if (Date.now() < this.warnAt) return
    this.warnAt = Date.now() + WINDOW_MS
    console.warn(requireGlobalQuota()
      ? "[rate-limit] shared quota unavailable; refusing requests"
      : "[rate-limit] Redis unavailable or unconfigured, using per-process sliding windows")
  }

  close() {
    this.redis?.disconnect()
    this.redis = undefined
    this.connecting = undefined
  }

  private async consumeRedis(keys: string[], limit: number) {
    if (!this.redis) {
      this.redis = new Redis(this.url!, {
        lazyConnect: true, enableOfflineQueue: false, connectTimeout: REDIS_TIMEOUT_MS,
        commandTimeout: REDIS_TIMEOUT_MS, maxRetriesPerRequest: 0, retryStrategy: () => null,
      })
      this.redis.on("error", () => this.warn())
      this.connecting = this.redis.connect()
    }
    const client = this.redis
    await this.connecting
    const [remaining, retry] = await client.eval(CONSUME, keys.length, ...keys, WINDOW_MS, limit, randomUUID()) as number[]
    if (!Number.isSafeInteger(remaining) || remaining < 0 || remaining >= limit ||
        !Number.isSafeInteger(retry) || retry < 0 || retry > WINDOW_MS) throw new Error("InvalidQuotaResponse")
    return decision(remaining, retry)
  }

  async consume(keys: string[], limit: number) {
    if (this.url && Date.now() >= this.retryAt) {
      let timer: ReturnType<typeof setTimeout> | undefined
      try {
        const deadline = new Promise<never>((_, reject) => {
          timer = setTimeout(() => reject(new Error("RateLimitTimeout")), REDIS_TIMEOUT_MS)
        })
        return await Promise.race([this.consumeRedis(keys, limit), deadline])
      } catch {
        this.retryAt = Date.now() + 5000
        this.close()
      } finally {
        clearTimeout(timer)
      }
    }
    this.warn()
    // A process-local counter would multiply the budget by the number of Web replicas.
    if (requireGlobalQuota()) return { ...decision(0, 5000), unavailable: true }
    return this.fallback.consume(keys, limit)
  }
}

const state = globalThis as typeof globalThis & { scholarLimiter?: RedisSlidingWindowRateLimiter }

export function closeRateLimiter() {
  state.scholarLimiter?.close()
  state.scholarLimiter = undefined
}

export async function enforceRateLimit(req: Request, scope: Scope, identity: Identity = {}): Promise<Response | null> {
  const raw = process.env[scope.toUpperCase() + "_RATE_LIMIT_PER_MIN"]?.trim() ?? ""
  const limit = /^[1-9]\d*$/.test(raw) && Number(raw) <= 10_000 ? Number(raw) : defaults[scope]
  const fields = {
    ip: resolveClientIp(req), user: identity.userId, org: identity.orgId ?? identity.userId,
    email: identity.email?.trim().toLowerCase(),
  }
  const keys: string[] = []
  for (const [name, value] of Object.entries(fields)) {
    if (value) keys.push("sk:limit:{" + scope + "}:" + name + ":" + createHash("sha256").update(value).digest("hex"))
  }
  const limiter = state.scholarLimiter ??= new RedisSlidingWindowRateLimiter(process.env.REDIS_URL?.trim())
  const result = await limiter.consume(keys, limit)
  if ("unavailable" in result) {
    return Response.json({ error: "Rate limit service unavailable" }, {
      status: 503, headers: { "Retry-After": "5", "Cache-Control": "no-store" },
    })
  }
  if (result.allowed) return null
  return Response.json({ error: "Rate limit exceeded" }, {
    status: 429,
    headers: {
      "Retry-After": String(Math.ceil(result.retryAfterMs / 1000)),
      "X-RateLimit-Limit": String(limit),
      "X-RateLimit-Remaining": "0",
      "Cache-Control": "no-store",
    },
  })
}
