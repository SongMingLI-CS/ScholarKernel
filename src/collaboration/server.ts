import { Server, type Document } from "@hocuspocus/server"
import { getSchema } from "@tiptap/core"
import { generateHTML, generateJSON } from "@tiptap/html/server"
import { prosemirrorJSONToYDoc, yDocToProsemirrorJSON } from "@tiptap/y-tiptap"
import { decode } from "next-auth/jwt"
import * as Y from "yjs"
import { parseRoomName } from "@/lib/collaboration/room"
import { canEditDocument, documentEditors, ticketSecret, withDocumentAccess } from "@/lib/collaboration/access"
import { revisionMode } from "@/lib/collaboration/revision-health"
import { sharedExtensions } from "@/lib/collaboration/extensions"
import { htmlToMarkdown, markdownToCanvasHtml } from "@/lib/markdown-bridge"
import { closeRoom, RoomAuthorization, type CheckSample } from "./authorization"
import { collaborationNotifications, hintKey } from "./notifications"
import type { Prisma } from "../../generated/prisma/client"

const extensions = sharedExtensions()
const schema = getSchema(extensions)
const maxPayload = 8 * 1024 * 1024
type Room = { id: string; userId: string }
type Snapshot = { version: number; state: Uint8Array }

function snapshot(document: Y.Doc) {
  const state = Y.encodeStateAsUpdate(document)
  if (state.byteLength > maxPayload) throw new Error("DocumentTooLarge")
  return Buffer.from(state)
}

async function lockDocument(tx: Prisma.TransactionClient, id: string) {
  await tx.$queryRaw`SELECT id FROM "Document" WHERE id = ${id} FOR UPDATE`
  const doc = await tx.document.findUniqueOrThrow({
    where: { id }, select: { version: true, content: true, revisions: {
      orderBy: { version: "desc" }, take: 1, select: { version: true, content: true, state: true },
    } },
  })
  const latest = doc.revisions[0]
  const snapshotVersion = latest?.state ? latest.version : latest && (await tx.documentRevision.findFirst({
    where: { documentId: id, state: { not: null } }, select: { version: true }, orderBy: { version: "desc" },
  }))?.version
  return { ...doc, mode: revisionMode(doc, latest, snapshotVersion) }
}

function currentSnapshot(doc: Awaited<ReturnType<typeof lockDocument>>): Snapshot | null {
  const latest = doc.revisions[0]
  if (doc.mode === "plain") return null
  if (doc.mode !== "collaborative" || !latest?.state) throw new Error("DocumentRevisionChanged")
  return { version: latest.version, state: latest.state }
}

// The same Markdown converted twice has different Yjs IDs. Seed once, under
// the document lock, or merging the first two replicas duplicates the text.
async function load({ id, userId }: Room) {
  return withDocumentAccess(userId, id, async tx => {
    const doc = await lockDocument(tx, id)
    const current = currentSnapshot(doc)
    if (current) return current
    const { content, version } = doc
    const seed = prosemirrorJSONToYDoc(schema, generateJSON(markdownToCanvasHtml(content), extensions), "default")
    try {
      const state = snapshot(seed)
      await tx.documentRevision.upsert({
        where: { documentId_version: { documentId: id, version } },
        create: { documentId: id, version, content, actorId: userId, state },
        update: { state },
      })
      return { version, state }
    } finally {
      seed.destroy()
    }
  })
}

// Serialize commits, not editing. The live room may receive more edits while
// this transaction runs; only merge its result back AFTER a successful commit.
async function save({ id, userId }: Room, local: Uint8Array) {
  return withDocumentAccess(userId, id, async tx => {
    const current = currentSnapshot(await lockDocument(tx, id))
    if (!current) throw new Error("DocumentRevisionChanged")
    const merged = new Y.Doc()
    try {
      Y.applyUpdate(merged, current.state)
      Y.applyUpdate(merged, local)
      const state = snapshot(merged)
      if (state.equals(current.state)) return current
      const content = htmlToMarkdown(generateHTML(yDocToProsemirrorJSON(merged, "default"), extensions))
      const version = current.version + 1
      await tx.documentRevision.create({ data: { documentId: id, actorId: userId, version, content, state } })
      await tx.document.update({ where: { id, version: current.version }, data: { version, content } })
      return { version, state }
    } finally {
      merged.destroy()
    }
  })
}

type Options = {
  port: number; address?: string; quiet?: boolean; debounce?: number; pollMs?: number
  notifications?: boolean
  onCheck?: (sample: CheckSample) => void
}

export function createCollaborationServer({
  pollMs = 1000, debounce = 1200, notifications = process.env.COLLAB_PG_NOTIFY !== "0", onCheck, ...options
}: Options) {
  const versions = new WeakMap<Document, number>()
  const byHint = new Map<string, Document>()
  const gates = new WeakMap<Document, RoomAuthorization>()
  const syncing = new Set<Document>()
  let timer: ReturnType<typeof setInterval> | undefined
  let listener: ReturnType<typeof collaborationNotifications> | undefined

  function gate(document: Document, id: string) {
    let current = gates.get(document)
    if (!current) {
      current = new RoomAuthorization(document, actors => documentEditors(id, actors), onCheck)
      gates.set(document, current)
    }
    return current
  }

  function apply(document: Document, revision: Snapshot) {
    if (document.isDestroyed || (versions.get(document) ?? -1) >= revision.version) return
    // No connection origin: broadcast to local peers, do not trigger another save.
    Y.applyUpdate(document, revision.state)
    versions.set(document, revision.version)
  }

  async function refresh(document: Document, id: string, reason: "poll" | "hint") {
    if (document.isDestroyed || !versions.has(document)) return
    const acl = gate(document, id)
    // Even if a large snapshot is in transit, do not postpone revocation.
    const { allowed, version } = await acl.check(reason)
    const [userId] = allowed
    const localVersion = versions.get(document)
    if (!userId || document.isDestroyed || syncing.has(document) || localVersion === undefined || version <= localVersion) return
    syncing.add(document)
    try {
      const latest = await withDocumentAccess(userId, id, tx => tx.documentRevision.findFirst({
        where: { documentId: id, version: { gt: localVersion } }, orderBy: { version: "desc" },
        select: { version: true, state: true },
      }))
      if (latest?.state && (await acl.check("apply")).allowed.size) {
        apply(document, { version: latest.version, state: latest.state })
      }
    } catch {
      closeRoom(document)
    } finally {
      syncing.delete(document)
    }
  }

  return new Server({
    ...options, stopOnSignals: false, debounce, maxDebounce: 6000,
    async onListen({ instance }) {
      const reconcile = (hint?: string) => {
        // Document changes are frequent: dispatch directly to the local room.
        // Membership changes are rarer and may apply to several documents.
        if (hint?.startsWith("d:")) {
          const target = byHint.get(hint)
          const id = target && parseRoomName(target.name)
          if (target && id) void refresh(target, id, "hint")
          return
        }
        for (const document of instance.documents.values()) {
          const id = parseRoomName(document.name)
          if (!id) continue
          if (hint?.startsWith("u:") && !document.getConnections().some(c => hintKey("u", c.context.userId) === hint)) continue
          void refresh(document, id, hint ? "hint" : "poll")
        }
      }
      timer = setInterval(reconcile, Math.max(50, Math.min(pollMs, 1000)))
      timer.unref()
      if (notifications) {
        listener = collaborationNotifications(reconcile)
        await listener.connect()
      }
    },
    async onDestroy() {
      clearInterval(timer)
      await listener?.close()
    },
    async onAuthenticate({ documentName, token }) {
      const id = parseRoomName(documentName)
      const data = await decode({ token, salt: "canvas-ticket", secret: ticketSecret() })
      if (!id || !data?.sub || data.documentId !== id || !await canEditDocument(data.sub, id)) throw new Error("Forbidden")
      return { userId: data.sub, id }
    },
    async beforeHandleMessage({ context, document, connection }) {
      const { allowed } = await gate(document, context.id).check("message")
      if (!allowed.has(context.userId) || !document.hasConnection(connection)) throw new Error("Forbidden")
    },
    async onLoadDocument({ context, document }) {
      apply(document, await load(context))
      const key = hintKey("d", context.id)
      byHint.set(key, document)
      document.once("destroy", () => {
        if (byHint.get(key) === document) byHint.delete(key)
      })
    },
    async onStoreDocument({ document, context }) {
      try {
        const revision = await save(context, snapshot(document))
        if ((await gate(document, context.id).check("apply")).allowed.size) apply(document, revision)
      } catch {
        // A rejected debounced store must not crash other rooms, or let this
        // replica keep serving state it could not authorize and persist.
        console.error("[collaboration] document store rejected; closing room")
        closeRoom(document)
      }
    },
  }, { maxPayload })
}
