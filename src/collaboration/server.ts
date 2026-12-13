import { Server, type Document } from "@hocuspocus/server"
import { getSchema } from "@tiptap/core"
import { generateHTML, generateJSON } from "@tiptap/html/server"
import { prosemirrorJSONToYDoc, yDocToProsemirrorJSON } from "@tiptap/y-tiptap"
import { decode } from "next-auth/jwt"
import * as Y from "yjs"
import { parseRoomName } from "@/lib/collaboration/room"
import { canEditDocument, ticketSecret, withDocumentAccess } from "@/lib/collaboration/access"
import { sharedExtensions } from "@/lib/collaboration/extensions"
import { htmlToMarkdown, markdownToCanvasHtml } from "@/lib/markdown-bridge"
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
  return tx.document.findUniqueOrThrow({
    where: { id }, select: { version: true, content: true, revisions: {
      orderBy: { version: "desc" }, take: 1, select: { version: true, state: true },
    } },
  })
}

function currentSnapshot(doc: Awaited<ReturnType<typeof lockDocument>>): Snapshot | null {
  const latest = doc.revisions[0]
  return latest?.version === doc.version && latest.state ? { version: latest.version, state: latest.state } : null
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

// Check recipients as well as senders: a revoked editor may be completely idle.
async function authorizedEditors(document: Document, id: string) {
  const connections = document.getConnections()
  const users = new Set(connections.map(c => (c.context as Room).userId))
  await Promise.all(Array.from(users, async userId => {
    if (!await canEditDocument(userId, id).catch(() => false)) {
      users.delete(userId)
      for (const connection of connections) {
        if (connection.context.userId === userId) connection.close({ code: 4403, reason: "Forbidden" })
      }
    }
  }))
  return users
}

function closeRoom(document: Document) {
  for (const connection of document.getConnections()) connection.close({ code: 1011, reason: "Document unavailable" })
}

type Options = { port: number; address?: string; quiet?: boolean; debounce?: number; pollMs?: number }

export function createCollaborationServer({ pollMs = 1000, debounce = 1200, ...options }: Options) {
  const versions = new WeakMap<Document, number>()
  const polling = new Set<Document>()
  let timer: ReturnType<typeof setInterval> | undefined

  function apply(document: Document, revision: Snapshot) {
    if (document.isDestroyed || (versions.get(document) ?? -1) >= revision.version) return
    // No connection origin: broadcast to local peers, do not trigger another save.
    Y.applyUpdate(document, revision.state)
    versions.set(document, revision.version)
  }

  async function poll(document: Document) {
    const id = parseRoomName(document.name)
    const version = versions.get(document)
    if (!id || version === undefined || polling.has(document) || document.isDestroyed) return
    polling.add(document)
    try {
      const [userId] = await authorizedEditors(document, id)
      if (!userId || document.isDestroyed) return
      const latest = await withDocumentAccess(userId, id, tx => tx.documentRevision.findFirst({
        where: { documentId: id, version: { gt: version } }, orderBy: { version: "desc" },
        select: { version: true, state: true },
      }))
      if (latest?.state && (await authorizedEditors(document, id)).size) {
        apply(document, { version: latest.version, state: latest.state })
      }
    } catch {
      // Revocation between ACL and read, or a failed check: never fail open.
      closeRoom(document)
    } finally {
      polling.delete(document)
    }
  }

  return new Server({
    ...options, stopOnSignals: false, debounce, maxDebounce: 6000,
    async onListen({ instance }) {
      timer = setInterval(() => {
        for (const document of instance.documents.values()) void poll(document)
      }, pollMs)
      timer.unref()
    },
    async onDestroy() { clearInterval(timer) },
    async onAuthenticate({ documentName, token }) {
      const id = parseRoomName(documentName)
      const data = await decode({ token, salt: "canvas-ticket", secret: ticketSecret() })
      if (!id || !data?.sub || data.documentId !== id || !await canEditDocument(data.sub, id)) throw new Error("Forbidden")
      return { userId: data.sub, id }
    },
    async beforeHandleMessage({ context, document, connection }) {
      const allowed = await authorizedEditors(document, context.id)
      if (!allowed.has(context.userId) || !document.hasConnection(connection)) throw new Error("Forbidden")
    },
    async onLoadDocument({ context, document }) {
      apply(document, await load(context))
    },
    async onStoreDocument({ document, context }) {
      try {
        const revision = await save(context, snapshot(document))
        if ((await authorizedEditors(document, context.id)).size) apply(document, revision)
      } catch {
        // A rejected debounced store must not crash other rooms, or let this
        // replica keep serving state it could not authorize and persist.
        console.error("[collaboration] document store rejected; closing room")
        closeRoom(document)
      }
    },
  }, { maxPayload })
}
