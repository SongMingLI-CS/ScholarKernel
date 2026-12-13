import type { Document } from "@hocuspocus/server"

export type Member = { userId: string; version: number }
export type RoomAccess = { allowed: Set<string>; version: number }
export type CheckReason = "message" | "poll" | "hint" | "apply"
export type CheckSample = { actors: number; messages: number; queries: number; hint: boolean; failed: boolean }

export function closeRoom(document: Document) {
  for (const connection of document.getConnections()) {
    connection.close({ code: 1011, reason: "Document unavailable" })
  }
}

const empty = (): RoomAccess => ({ allowed: new Set(), version: 0 })

/**
 * A batch contains requests queued BEFORE its SQL starts. Never reuse a
 * completed decision, or admit a later frame against an older in-flight read.
 * At most one lookup runs per room. Invalidations and newly joined recipients
 * force a fresh snapshot before the waiting frames can be applied.
 */
export class RoomAuthorization {
  private epoch = 0
  private pending?: { result: Promise<RoomAccess>; sample: CheckSample }
  private tail = Promise.resolve()

  constructor(
    private readonly document: Document,
    private readonly lookup: (actors: string[]) => Promise<Member[]>,
    private readonly observe?: (sample: CheckSample) => void,
  ) {}

  check(reason: CheckReason): Promise<RoomAccess> {
    if (reason === "hint") this.epoch++
    if (!this.pending) {
      const sample = { queries: 0, actors: 0, messages: 0, hint: false, failed: false }
      const result = this.tail.then(() => new Promise<void>(resolve => setImmediate(resolve))).then(() => {
        this.pending = undefined
        return this.authorize(sample)
      })
      this.pending = { result, sample }
      this.tail = result.then(() => undefined, () => undefined)
    }
    if (reason === "message") this.pending.sample.messages++
    if (reason === "hint") this.pending.sample.hint = true
    return this.pending.result
  }

  private async authorize(sample: CheckSample): Promise<RoomAccess> {
    let timer: ReturnType<typeof setTimeout> | undefined
    // Includes waiting for a pooled connection and any stale-answer retries.
    const deadline = new Promise<never>((_, reject) => {
      timer = setTimeout(() => reject(new Error("AccessCheckTimeout")), 750)
    })
    try {
      while (!this.document.isDestroyed) {
        const epoch = this.epoch
        const actors = new Set<string>(this.document.getConnections().map(c => c.context.userId))
        if (!actors.size) break
        sample.queries++
        sample.actors = actors.size
        const rows = await Promise.race([this.lookup([...actors]), deadline])
        if (this.document.isDestroyed) break
        const recipients = this.document.getConnections()
        if (epoch !== this.epoch || recipients.some(c => !actors.has(c.context.userId))) continue
        const allowed = new Set(rows.map(row => row.userId))
        for (const connection of recipients) {
          if (!allowed.has(connection.context.userId)) connection.close({ code: 4403, reason: "Forbidden" })
        }
        return { allowed, version: rows[0]?.version ?? 0 }
      }
    } catch {
      sample.failed = true
      closeRoom(this.document)
    } finally {
      clearTimeout(timer)
      this.observe?.(sample)
    }
    return empty()
  }
}
