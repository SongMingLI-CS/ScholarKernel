import { createHash } from "node:crypto"
import { hostname } from "node:os"
import Redis from "ioredis"

// Redis time avoids clock skew between Web and Worker hosts. Keep both keys in
// one hash slot. Never include customer IDs, request bodies or database names.
const TTL = 20
export const BEAT_INTERVAL = 5000
export type QueueAges = { agentSeconds: number; documentSeconds: number }

function keys() {
  const namespace = process.env.SK_WORKER_HEALTH_NAMESPACE?.trim() || "default"
  const prefix = "sk:worker:{" + createHash("sha256").update(namespace).digest("hex") + "}"
  return [prefix + ":seen", prefix + ":ages"] as const
}

export function workerIdentity(pid: number) {
  const id = process.env.SK_WORKER_INSTANCE_ID?.trim() || hostname() + ":" + pid
  return createHash("sha256").update(id).digest("hex")
}

const WRITE = `
local now = tonumber(redis.call("TIME")[1])
local ttl = tonumber(ARGV[1])
local expired = redis.call('ZRANGEBYSCORE', KEYS[1], '-inf', now-ttl, 'LIMIT', 0, 128)
for _, id in ipairs(expired) do
  redis.call('ZREM', KEYS[1], id)
  redis.call('HDEL', KEYS[2], id)
end
if ARGV[3] == '' then
  redis.call('ZREM', KEYS[1], ARGV[2])
  redis.call('HDEL', KEYS[2], ARGV[2])
else
  redis.call('ZADD', KEYS[1], now, ARGV[2])
  redis.call('HSET', KEYS[2], ARGV[2], ARGV[3])
  redis.call('EXPIRE', KEYS[1], ttl)
  redis.call('EXPIRE', KEYS[2], ttl)
end
return 1
`

const READ = `
local now = tonumber(redis.call('TIME')[1])
local ttl = tonumber(ARGV[1])
local id = ARGV[2]
if id == '' then id = redis.call('ZREVRANGE', KEYS[1], 0, 0)[1] end
if not id then return nil end
local seen = tonumber(redis.call('ZSCORE', KEYS[1], id))
if not seen or seen <= now-ttl or seen > now then return nil end
return {now-seen, redis.call('ZCOUNT', KEYS[1], now-ttl+1, now), redis.call('HGET', KEYS[2], id)}
`

async function withRedis<T>(url: string, run: (client: Redis) => Promise<T>) {
  if (!url || !["redis:", "rediss:"].includes(new URL(url).protocol)) throw new Error("RedisRequired")
  const client = new Redis(url, {
    lazyConnect: true, enableOfflineQueue: false, connectTimeout: 800, commandTimeout: 800,
    retryStrategy: () => null, maxRetriesPerRequest: 0,
  })
  client.on("error", () => { /* The caller reports availability, never connection details. */ })
  let timer: ReturnType<typeof setTimeout> | undefined
  try {
    const deadline = new Promise<never>((_, reject) => {
      timer = setTimeout(() => reject(new Error("HeartbeatTimeout")), 1800)
    })
    return await Promise.race([client.connect().then(() => run(client)), deadline])
  } finally {
    clearTimeout(timer)
    client.disconnect()
  }
}

export async function publishWorkerHealth(url: string, identity: string, ages: QueueAges | null) {
  await withRedis(url, client => client.eval(WRITE, 2, ...keys(), TTL, identity, ages ? JSON.stringify(ages) : ""))
}

export async function readWorkerHealth(identity = "") {
  const url = process.env.REDIS_URL?.trim() ?? ""
  try {
    const sample = await withRedis(url, client => client.eval(READ, 2, ...keys(), TTL, identity))
    if (!Array.isArray(sample) || sample.length !== 3) throw new Error()
    const [heartbeatAgeSeconds, activeWorkers, data] = sample
    const { agentSeconds, documentSeconds } = JSON.parse(data)
    if (![heartbeatAgeSeconds, activeWorkers, agentSeconds, documentSeconds]
      .every(n => Number.isSafeInteger(n) && n >= 0) || activeWorkers < 1 || heartbeatAgeSeconds >= TTL) {
      throw new Error()
    }
    const limit = Number(process.env.SK_MAX_QUEUE_AGE_SECONDS?.trim() || "300")
    if (!Number.isSafeInteger(limit) || limit < 1 || limit > 86400) throw new Error()
    // A busy live consumer should not be recycled simply because its fleet has a backlog.
    const overdue = Math.max(agentSeconds, documentSeconds) > limit
    return { status: !identity && overdue ? "unavailable" : "ready", heartbeatAgeSeconds,
      activeWorkers, oldestAgentSeconds: agentSeconds, oldestDocumentSeconds: documentSeconds, overdue }
  } catch {
    return { status: "unavailable" }
  }
}
