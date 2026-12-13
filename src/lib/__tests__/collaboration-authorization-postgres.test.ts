import { randomUUID } from "node:crypto"
import { HocuspocusProvider } from "@hocuspocus/provider"
import { encode } from "next-auth/jwt"
import { Client } from "pg"
import { expect, it, vi } from "vitest"
import * as Y from "yjs"
import type { CheckSample } from "@/collaboration/authorization"
import { collaborationNotifications, hintKey } from "@/collaboration/notifications"

const restricted = process.env.SCHOLAR_TEST_RLS === "1"

it.runIf(restricted)("fences a team downgrade on two WebSocket servers even with one notification path offline", async () => {
  const url = new URL(process.env.DATABASE_URL!)
  if (!["localhost", "127.0.0.1", "[::1]"].includes(url.hostname)) throw new Error("Use a disposable loopback database")
  vi.stubEnv("AUTH_SECRET", randomUUID())
  const { prisma } = await import("@/lib/prisma")
  const { createCollaborationServer } = await import("@/collaboration/server")
  const { ticketSecret, documentEditors, withDocumentAccess, DocumentAccessDenied } = await import("@/lib/collaboration/access")
  const { withOrganization } = await import("@/lib/auth/rbac")
  const [acl] = await prisma.$queryRaw<{ scoped: boolean }[]>`SELECT row_security_active('"Document"') AS scoped`
  expect(acl.scoped).toBe(true)
  const [owner, researcher, team] = [randomUUID(), randomUUID(), randomUUID()]
  const users = [owner, researcher]
  const samples: CheckSample[][] = [[], []]
  const servers = [true, false].map((notifications, index) => createCollaborationServer({
    port: 0, address: "127.0.0.1", quiet: true, debounce: 100, notifications,
    onCheck: sample => samples[index].push(sample),
  }))
  const clients: HocuspocusProvider[] = []
  const sockets: Client[] = []
  const hints: string[] = []
  const listener = collaborationNotifications(hint => hints.push(hint), () => {
    const client = new Client({ connectionString: url.href })
    sockets.push(client)
    return client
  })

  try {
    await prisma.user.createMany({ data: users.map(id => ({ id })) })
    const doc = await prisma.$transaction(async tx => {
      await tx.$queryRaw`SELECT set_config('app.current_org_id', ${team}, true)`
      await tx.organization.create({ data: {
        id: team, name: "Research", members: { create: [
          { userId: owner, role: "owner" }, { userId: researcher, role: "researcher" },
        ] },
      } })
      const conversation = await tx.conversation.create({ data: { userId: owner, organizationId: team } })
      return tx.document.create({ data: { conversationId: conversation.id, content: "Shared draft" } })
    })
    const changeRole = (role: "viewer" | "researcher") => withOrganization(owner, team, "manage", tx =>
      tx.organizationMember.update({
        where: { organizationId_userId: { organizationId: team, userId: researcher } }, data: { role },
      }))
    expect((await documentEditors(doc.id, [...users, researcher])).map(row => row.userId).sort()).toEqual([...users].sort())
    await Promise.all(servers.map(server => server.listen()))
    await listener.connect()
    const connect = async (index: number, userId: string) => {
      const token = await encode({ secret: ticketSecret(), salt: "canvas-ticket", token: { sub: userId, documentId: doc.id }, maxAge: 90 })
      const client = new HocuspocusProvider({
        url: servers[index].webSocketURL, name: "document:" + doc.id, token, document: new Y.Doc(),
      })
      clients.push(client)
      return client
    }
    const author = await connect(0, owner)
    await connect(0, researcher)
    await connect(1, researcher)
    await vi.waitFor(() => {
      for (const client of clients) expect(client.document.getXmlFragment("default").toString()).toContain("Shared draft")
    }, { timeout: 5000 })
    expect(servers[0].hocuspocus.getConnectionsCount()).toBe(2)
    expect(servers[1].hocuspocus.getConnectionsCount()).toBe(1)

    // Exercise actual WebSocket frames, not an estimate from socket count.
    samples[0].length = 0
    const frames = 64
    for (let i = 0; i < frames; i++) author.sendStateless("presence-" + i)
    const sent = () => samples[0].reduce((total, row) => total + row.messages, 0)
    await vi.waitFor(() => expect(sent()).toBeGreaterThanOrEqual(frames), { timeout: 3000 })
    const batches = samples[0].filter(sample => sample.messages)
    const queries = batches.reduce((total, sample) => total + sample.queries, 0)
    expect(batches.every(sample => !sample.failed && sample.actors === 2)).toBe(true)
    expect(queries).toBeLessThan(sent())
    const messages = sent()

    // Ending our own listener exercises the real reconnect path. Server 0
    // still gets a database hint; server 1 must independently reconcile.
    hints.length = 0
    await sockets[0].end()
    await vi.waitFor(() => expect(hints).toContain("all"))
    hints.length = 0
    samples.forEach(rows => { rows.length = 0 })
    const start = performance.now()
    await changeRole("viewer")
    const [hintMs, fallbackMs] = await Promise.all(servers.map(async (server, index) => {
      await vi.waitFor(() => expect(server.hocuspocus.getConnectionsCount()).toBe(index ? 0 : 1), {
        interval: 10, timeout: 2300,
      })
      return Math.round(performance.now() - start)
    }))
    await vi.waitFor(() => expect(samples[0].some(row => row.hint)).toBe(true))
    expect(samples[1].some(row => row.hint)).toBe(false)
    expect(await documentEditors(doc.id, users)).toEqual([{ userId: owner, version: 1 }])
    const write = vi.fn(async () => undefined)
    await expect(withDocumentAccess(researcher, doc.id, write)).rejects.toBeInstanceOf(DocumentAccessDenied)
    expect(write).not.toHaveBeenCalled()
    console.info("[collaboration] local two-server sample", { messages, queries, hintMs, fallbackMs })

    // An allowed owner can still publish, but neither former recipient receives it.
    const paragraph = new Y.XmlElement("paragraph")
    author.document.transact(() => {
      author.document.getXmlFragment("default").push([paragraph])
      const text = new Y.XmlText()
      paragraph.push([text])
      text.insert(0, "Owner revision")
    })
    await vi.waitFor(async () => {
      const stored = await withDocumentAccess(owner, doc.id, tx => tx.document.findUniqueOrThrow({ where: { id: doc.id } }))
      expect(stored.content).toContain("Owner revision")
    }, { timeout: 3000 })
    for (const peer of clients.slice(1)) expect(peer.document.getXmlFragment("default").toString()).not.toContain("Owner revision")
    await vi.waitFor(() => expect(sockets.length).toBeGreaterThan(1), { timeout: 7500 })
    await vi.waitFor(() => expect(hints).toContain("all"))
    await changeRole("researcher")
    await vi.waitFor(() => expect(hints).toContain(hintKey("u", researcher)))
    expect((await documentEditors(doc.id, [researcher])).length).toBe(1)
  } finally {
    for (const server of servers) server.hocuspocus.closeConnections()
    for (const client of clients) {
      client.destroy()
      client.document.destroy()
    }
    await listener.close()
    await Promise.all(servers.map(server => server.destroy()))
    await prisma.user.deleteMany({ where: { id: { in: users } } })
    await prisma.$disconnect()
    vi.unstubAllEnvs()
  }
}, 20_000)
