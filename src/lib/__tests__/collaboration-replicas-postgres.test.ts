import { randomUUID } from "node:crypto"
import { expect, it, vi } from "vitest"
import * as Y from "yjs"
import { HocuspocusProvider } from "@hocuspocus/provider"
import { encode } from "next-auth/jwt"

function appendParagraph(document: Y.Doc, text: string) {
  const paragraph = new Y.XmlElement("paragraph")
  const node = new Y.XmlText()
  document.transact(() => {
    document.getXmlFragment("default").push([paragraph])
    paragraph.push([node])
    node.insert(0, text)
  })
}

it.runIf(process.env.SCHOLAR_TEST_JOB_DB === "1")(
  "merges simultaneous edits on independent WebSocket servers and ejects an idle revoked editor",
  async () => {
    vi.stubEnv("AUTH_SECRET", randomUUID())
    const { prisma } = await import("@/lib/prisma")
    const { createCollaborationServer } = await import("@/collaboration/server")
    const { ticketSecret } = await import("@/lib/collaboration/access")
    const owner = randomUUID()
    const editor = randomUUID()
    await prisma.user.createMany({ data: [{ id: owner }, { id: editor }] })
    const instances = [0, 1].map(() => createCollaborationServer({
      port: 0, address: "127.0.0.1", quiet: true, debounce: 100,
    }))
    const clients: HocuspocusProvider[] = []
    try {
      const conversation = await prisma.conversation.create({ data: { userId: owner } })
      const { id } = await prisma.document.create({ data: {
        conversationId: conversation.id, content: "Canonical seed", editors: { create: { userId: editor } },
      } })
      const name = "document:" + id
      await Promise.all(instances.map(server => server.listen()))
      const connect = async (index: number, userId: string) => {
        const token = await encode({ secret: ticketSecret(), salt: "canvas-ticket", token: { sub: userId, documentId: id }, maxAge: 90 })
        const client = new HocuspocusProvider({ url: instances[index].webSocketURL, name, token, document: new Y.Doc() })
        clients.push(client)
        return client
      }
      const [a, b] = await Promise.all([connect(0, owner), connect(1, editor)])
      const text = (client: HocuspocusProvider) => client.document.getXmlFragment("default").toString()
      await vi.waitFor(() => {
        for (const client of [a, b]) expect(text(client)).toContain("Canonical seed")
      }, { timeout: 5000 })
      expect(await prisma.documentRevision.count({ where: { documentId: id } })).toBe(1)
      appendParagraph(a.document, "owner note")
      appendParagraph(b.document, "editor note")
      await vi.waitFor(async () => {
        const stored = await prisma.document.findUniqueOrThrow({ where: { id } })
        expect(text(a)).toBe(text(b))
        for (const content of [stored.content, text(a)]) {
          expect(content.match(/Canonical seed/g)).toHaveLength(1)
          expect(content).toContain("owner note")
          expect(content).toContain("editor note")
        }
      }, { timeout: 6000 })
      const version = (await prisma.document.findUniqueOrThrow({ where: { id } })).version
      expect(version).toBe(3)
      expect(instances[1].hocuspocus.getConnectionsCount()).toBe(1)
      // No client write or navigation triggers the revocation. Use the
      // production poll interval and allow one extra interval for CI load.
      const started = performance.now()
      await prisma.documentEditor.delete({ where: { documentId_userId: { documentId: id, userId: editor } } })
      await vi.waitFor(() => expect(instances[1].hocuspocus.getConnectionsCount()).toBe(0), { timeout: 2300 })
      expect(performance.now() - started).toBeLessThan(2400)
      expect(instances[0].hocuspocus.getConnectionsCount()).toBe(1)
      appendParagraph(a.document, "after revocation")
      await vi.waitFor(async () => {
        const stored = await prisma.document.findUniqueOrThrow({ where: { id } })
        expect(stored.content).toContain("after revocation")
        expect(stored.version).toBe(version + 1)
      }, { timeout: 5000 })
      expect(text(b)).not.toContain("after revocation")
    } finally {
      for (const client of clients) {
        client.destroy()
        client.document.destroy()
      }
      await Promise.all(instances.map(server => server.destroy()))
      await prisma.user.deleteMany({ where: { id: { in: [owner, editor] } } })
      await prisma.$disconnect()
      vi.unstubAllEnvs()
    }
  }, 20_000,
)
