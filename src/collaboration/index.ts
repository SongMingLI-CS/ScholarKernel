import "dotenv/config"
import { Server } from "@hocuspocus/server"
import { getSchema } from "@tiptap/core"
import { generateHTML, generateJSON } from "@tiptap/html/server"
import { prosemirrorJSONToYDoc, yDocToProsemirrorJSON } from "@tiptap/y-tiptap"
import { decode } from "next-auth/jwt"
import * as Y from "yjs"
import { parseRoomName } from "@/lib/collaboration/room"
import { canEditDocument, ticketSecret } from "@/lib/collaboration/access"
import { sharedExtensions } from "@/lib/collaboration/extensions"
import { htmlToMarkdown, markdownToCanvasHtml } from "@/lib/markdown-bridge"
import { prisma, closePrisma } from "@/lib/prisma"

const extensions = sharedExtensions()
const schema = getSchema(extensions)
const versions = new WeakMap<Y.Doc, number>()

const server = new Server({
  port: Number(process.env.COLLAB_PORT || 1234),
  stopOnSignals: false, debounce: 1200, maxDebounce: 6000,
  async onAuthenticate({ documentName, token }) {
    const id = parseRoomName(documentName)
    const data = await decode({ token, salt: "canvas-ticket", secret: ticketSecret() })
    if (!id || !data?.sub || data.documentId !== id || !await canEditDocument(data.sub, id)) throw new Error("Forbidden")
    return { userId: data.sub, id }
  },
  async beforeHandleMessage({ context }) {
    if (!await canEditDocument(context.userId, context.id)) throw new Error("Forbidden")
  },
  async onLoadDocument({ context, document }) {
    const doc = await prisma.document.findUniqueOrThrow({
      where: { id: context.id }, include: { revisions: { orderBy: { version: "desc" }, take: 1 } },
    })
    const previous = doc.revisions[0]
    versions.set(document, doc.version)
    if (previous?.version === doc.version && previous.state) {
      Y.applyUpdate(document, previous.state)
    } else {
      const content = generateJSON(markdownToCanvasHtml(doc.content), extensions)
      const seed = prosemirrorJSONToYDoc(schema, content, "default")
      Y.applyUpdate(document, Y.encodeStateAsUpdate(seed))
      seed.destroy()
    }
  },
  async onStoreDocument({ document, context }) {
    const version = versions.get(document)
    const { id, userId } = context as { id: string; userId: string }
    if (!version || !await canEditDocument(userId, id)) throw new Error("Forbidden")
    const state = Y.encodeStateAsUpdate(document)
    const content = htmlToMarkdown(generateHTML(yDocToProsemirrorJSON(document, "default"), extensions))
    if (state.byteLength > 8 * 1024 * 1024) throw new Error("DocumentTooLarge")
    await prisma.$transaction(async tx => {
      const original = await tx.document.findUniqueOrThrow({ where: { id, version } })
      await tx.documentRevision.createMany({ skipDuplicates: true, data: [
        { documentId: id, version, actorId: userId, content: original.content },
        { documentId: id, version: version + 1, actorId: userId, content, state: Buffer.from(state) },
      ] })
      await tx.document.update({ where: { id, version }, data: { content, version: { increment: 1 } } })
    })
    versions.set(document, version + 1)
  },
}, { maxPayload: 8 * 1024 * 1024 })

async function shutdown() {
  await server.destroy()
  await closePrisma()
}
process.once("SIGTERM", shutdown)
process.once("SIGINT", shutdown)
void server.listen()
