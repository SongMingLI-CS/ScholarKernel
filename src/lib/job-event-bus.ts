import Redis from "ioredis"
import type { JobEvent } from "@/lib/agent-job-protocol"

export interface JobEventBus {
  publish(jobId: string, event: JobEvent): Promise<void>
  read(jobId: string, after: number): Promise<JobEvent[]>
}

const PAGE_SIZE = 64

export class InMemoryEventBus implements JobEventBus {
  private readonly jobs = new Map<string, JobEvent[]>()

  async publish(jobId: string, event: JobEvent) {
    if (Buffer.byteLength(JSON.stringify(event)) > 16 * 1024) return
    const list = this.jobs.get(jobId) ?? []
    this.jobs.delete(jobId)
    this.jobs.set(jobId, [...list, event].slice(-24))
    if (this.jobs.size > 64) this.jobs.delete(this.jobs.keys().next().value!)
  }

  async read(jobId: string, after: number) {
    return (this.jobs.get(jobId) ?? []).filter((event) => event.seq > after)
  }
}

export class RedisStreamsEventBus implements JobEventBus {
  private readonly redis: Redis
  private retryAt = 0
  private connecting: Promise<void> | undefined

  constructor(url: string) {
    this.redis = new Redis(url, {
      lazyConnect: true, enableOfflineQueue: false, connectTimeout: 1000, commandTimeout: 1000,
      maxRetriesPerRequest: 0, retryStrategy: () => null,
    })
    this.redis.on("error", () => this.reportFailure())
  }

  close() { this.redis.disconnect() }

  private reportFailure() {
    if (this.retryAt <= Date.now()) {
      console.warn("[agent job events] Redis unavailable, reading committed events from PostgreSQL")
    }
    this.retryAt = Date.now() + 5000
  }

  private async connect() {
    if (this.redis.status === "ready") return true
    if (this.retryAt > Date.now()) return false
    this.connecting ??= this.redis.connect().finally(() => { this.connecting = undefined })
    await this.connecting
    return true
  }

  async publish(jobId: string, event: JobEvent) {
    const key = `sk:job-events:${jobId}`
    const serialized = JSON.stringify(event)
    if (Buffer.byteLength(serialized) > 256 * 1024) return
    try {
      if (!await this.connect()) return
      const result = await this.redis.multi()
        .xadd(key, "MAXLEN", "~", 128, `${event.seq}-0`, "event", serialized)
        .expire(key, 3600)
        .exec()
      if (result?.some(([err]) => err)) this.reportFailure()
    } catch {
      this.reportFailure()
    }
  }

  async read(jobId: string, after: number): Promise<JobEvent[]> {
    try {
      if (!await this.connect()) return []
      const rows = await this.redis.xrange(`sk:job-events:${jobId}`, `${after + 1}-0`, "+", "COUNT", PAGE_SIZE)
      return rows.map(([, fields]) => JSON.parse(fields[1]!) as JobEvent)
    } catch {
      this.reportFailure()
      return []
    }
  }
}

const state = globalThis as typeof globalThis & { scholarJobBus?: JobEventBus }
export function jobEventBus() {
  return state.scholarJobBus ??= process.env.REDIS_URL
    ? new RedisStreamsEventBus(process.env.REDIS_URL)
    : new InMemoryEventBus()
}

export function closeJobEventBus() {
  if (state.scholarJobBus instanceof RedisStreamsEventBus) state.scholarJobBus.close()
  delete state.scholarJobBus
}
