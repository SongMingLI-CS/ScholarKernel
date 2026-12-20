import type { ScholarDocument } from "./db-types"
import { createDocument, fetchDocument, patchDocument } from "./conversation-api"
import { ApiResponseError, isApiUnauthorizedError } from "./api-fetch"

export type SavePhase = "queued" | "saving" | "saved" | "failed" | "conflict" | "collaboration" | "review" | "unauthorized"
export type SaveSnapshot = { draft: ScholarDocument; phase: SavePhase; server?: ScholarDocument }
type Entry = SaveSnapshot & {
  timer?: ReturnType<typeof setTimeout>
  editSeq: number
  ackSeq: number
  inFlight: boolean
  create?: { draft: ScholarDocument; seq: number }
  messageId?: string
}

const storage = { createDocument, fetchDocument, patchDocument }
const same = (a: ScholarDocument, b: ScholarDocument) => a.title === b.title && a.content === b.content
const paused = (e: Entry) => ["failed", "conflict", "collaboration", "review", "unauthorized"].includes(e.phase)

/** One outstanding write per logical draft. No document content is written to browser storage. */
export class CanvasSaveQueue {
  private entries = new Set<Entry>()
  private suspended = false
  setSuspended(value: boolean) {
    this.suspended = value
    for (const entry of this.entries) {
      clearTimeout(entry.timer)
      if (!value && entry.phase === "queued") void this.flush(entry)
    }
  }
  constructor(
    private notify: (snapshot: SaveSnapshot, previousId: string, messageId?: string) => void,
    private api: typeof storage = storage,
  ) {}

  find(doc: Pick<ScholarDocument, "id" | "conversationId">) {
    return [...this.entries].find(e => e.draft.conversationId === doc.conversationId &&
      (e.draft.id === doc.id || e.create?.draft.id === doc.id))
  }
  pending(conversationId?: string) {
    return [...this.entries].filter(e => e.editSeq > e.ackSeq && (!conversationId || e.draft.conversationId === conversationId))
  }
  private emit(e: Entry, previousId = e.draft.id) {
    if (this.entries.has(e)) this.notify({ draft: e.draft, phase: e.phase, server: e.server }, previousId, e.messageId)
  }
  schedule(doc: ScholarDocument, delay = 900, messageId?: string) {
    if (!doc.conversationId) return
    const e: Entry = this.find(doc) ?? { draft: doc, phase: "queued", editSeq: 0, ackSeq: 0, inFlight: false, messageId }
    this.entries.add(e)
    e.draft = { ...doc, id: e.draft.id, version: e.draft.version }
    e.editSeq++
    if (e.timer) clearTimeout(e.timer)
    if (!paused(e) && !e.inFlight) {
      e.phase = "queued"
      e.timer = setTimeout(() => void this.flush(e), delay)
    }
    this.emit(e)
  }
  /** Best effort before the browser suspends timers. No retries or forced overwrites. */
  flushQueued() {
    if (this.suspended) return
    for (const e of this.entries) {
      if (e.phase !== "queued" || e.inFlight) continue
      clearTimeout(e.timer)
      void this.flush(e)
    }
  }
  retry(doc: ScholarDocument) {
    const e = this.find(doc)
    if (!e || e.phase !== "failed") return
    e.phase = "queued"
    return this.flush(e)
  }
  discard(doc: ScholarDocument) {
    const entry = this.find(doc)
    if (entry) {
      clearTimeout(entry.timer)
      this.entries.delete(entry)
    }
  }
  clear(conversationId?: string) {
    for (const e of this.entries) if (!conversationId || e.draft.conversationId === conversationId) this.discard(e.draft)
  }

  private async flush(e: Entry) {
    if (this.suspended || e.inFlight || !this.entries.has(e) || paused(e)) return
    e.inFlight = true
    e.phase = "saving"
    this.emit(e)
    const creating = e.draft.id.startsWith("local-")
    if (creating) e.create ??= { draft: e.draft, seq: e.editSeq }
    const { draft, seq } = e.create ?? { draft: e.draft, seq: e.editSeq }
    const { id, conversationId, title, content, version } = draft
    try {
      let saved: ScholarDocument
      try {
        saved = creating
          ? await this.api.createDocument(conversationId, { clientDraftId: id, title, content, messageId: e.messageId })
          : await this.api.patchDocument(conversationId, id, { title, content, baseVersion: version })
      } catch (error) {
        if (!this.entries.has(e)) return
        if (isApiUnauthorizedError(error) || (error instanceof ApiResponseError && [403, 404].includes(error.status))) {
          e.phase = "unauthorized"
          return
        }
        const conflict = error instanceof ApiResponseError && [409, 428].includes(error.status)
        if (error instanceof ApiResponseError && (error.code === "COLLAB_REQUIRED" || error.code === "REVISION_REVIEW_REQUIRED")) {
          e.phase = error.code === "COLLAB_REQUIRED" ? "collaboration" : "review"
          e.server = await this.api.fetchDocument(conversationId, id).catch(() => undefined)
          return
        }
        if (creating) {
          e.phase = conflict ? "conflict" : "failed"
          return
        }
        const current = await this.api.fetchDocument(conversationId, id).catch(() => undefined)
        if (!current || !same(current, draft) || current.version < version || current.version > version + 1) {
          e.server = current
          e.phase = conflict || (current && current.version !== version) ? "conflict" : "failed"
          return
        }
        saved = current
      }
      if (!this.entries.has(e)) return
      if (saved.conversationId !== conversationId || (!creating && saved.id !== id) || !same(saved, draft)) {
        e.phase = "conflict"
        return
      }
      e.create = undefined
      e.ackSeq = seq
      e.draft = e.editSeq === seq ? saved : { ...e.draft, id: saved.id, version: saved.version }
      e.phase = e.editSeq === seq ? "saved" : "queued"
    } catch {
      e.phase = "failed"
    } finally {
      e.inFlight = false
      this.emit(e, id)
      if (e.phase === "saved") this.entries.delete(e)
      else if (e.phase === "queued") void this.flush(e)
    }
  }
}
