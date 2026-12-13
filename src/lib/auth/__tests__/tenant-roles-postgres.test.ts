import { randomUUID } from "node:crypto"
import { PrismaPg } from "@prisma/adapter-pg"
import { afterAll, beforeAll, describe, expect, it, vi } from "vitest"
import { PrismaClient } from "../../../../generated/prisma/client"

const actor = vi.hoisted(() => ({ id: "" }))
vi.mock("@/auth", () => ({ auth: async () => ({ user: { id: actor.id } }) }))

// A *disposable* database only. Both connections are actual runtime logins,
// not SET ROLE on a superuser pool. See docs/tenant-isolation.md.
describe.runIf(process.env.SCHOLAR_TEST_RLS === "1")("restricted PostgreSQL runtime roles", () => {
  let web: PrismaClient
  let worker: PrismaClient
  const [a, b] = [randomUUID(), randomUUID()]
  const ids = [a, b]

  beforeAll(async () => {
    for (const url of [process.env.DATABASE_URL, process.env.WORKER_DATABASE_URL]) {
      if (!url || !["127.0.0.1", "localhost", "[::1]"].includes(new URL(url).hostname)) {
        throw new Error("Use two isolated loopback test logins")
      }
    }
    vi.stubEnv("AUTH_SINGLE_USER", "0")
    vi.stubEnv("SCHOLAR_HOSTED_MODE", "0")
    vi.stubEnv("DATABASE_POOL_MAX", "1")
    web = (await import("@/lib/prisma")).prisma
    worker = new PrismaClient({ adapter: new PrismaPg({ connectionString: process.env.WORKER_DATABASE_URL, max: 1 }) })
    const role = async (db: PrismaClient) => {
      const [info] = await db.$queryRaw<{ name: string; scoped: boolean; queue: boolean; auth: boolean }[]>`
        SELECT current_user::text AS name,
               row_security_active('"Conversation"') AND row_security_active('"Message"')
               AND row_security_active('"AgentJob"') AND row_security_active('"UserBilling"')
               AND NOT has_schema_privilege('public', 'CREATE') AS scoped,
               has_table_privilege('sk_agent_queue', 'SELECT') AS queue,
               has_table_privilege('"Account"', 'SELECT') AS auth
      `
      return info
    }
    const runtime = await role(web)
    const background = await role(worker)
    expect(runtime).toMatchObject({ scoped: true, queue: false, auth: true })
    expect(background).toMatchObject({ scoped: true, queue: true, auth: false })
    expect(runtime.name).not.toBe(background.name)
    await web.user.createMany({ data: ids.map(id => ({ id })) })
  })

  afterAll(async () => {
    if (web) {
      await web.user.deleteMany({ where: { id: { in: ids } } })
      await web.$disconnect()
    }
    await worker?.$disconnect()
    vi.unstubAllEnvs()
  })

  // Resolve the worker module graph against its real, separate Prisma pool.
  async function runAsWorker(run: () => Promise<void>) {
    vi.resetModules()
    vi.doMock("@/lib/prisma", () => ({ prisma: worker }))
    try {
      await run()
    } finally {
      vi.doUnmock("@/lib/prisma")
      vi.resetModules()
    }
  }

  it("creates personal workspaces, scopes account records and clears pooled state after commit or rollback", async () => {
    const { withPersonalOrganization: scoped } = await import("../tenant")
    const { creditBalance } = await import("@/lib/billing/ledger")
    const { recordTokenUsage } = await import("@/lib/billing/token-audit")
    await Promise.all(ids.map(async userId => {
      await scoped(userId, async tx => {
        expect(await tx.workspace.findMany()).toMatchObject([{ organizationId: userId }])
        await tx.userSetting.create({ data: { userId } })
      })
      await creditBalance({ userId, idempotencyKey: randomUUID(), type: "grant", amountMicroUsd: 100n })
      await recordTokenUsage({ userId, inputTokens: 2, outputTokens: 1, modelUsed: "test" })
    }))
    for (const id of ids) {
      await scoped(id, async tx => {
        expect(await tx.userSetting.findMany()).toMatchObject([{ userId: id }])
        expect(await tx.userBilling.findMany()).toMatchObject([{ userId: id, tokenUsed: 3 }])
        expect(await tx.tokenAuditLog.findMany()).toMatchObject([{ userId: id }])
        expect(await tx.billingLedger.findMany()).toMatchObject([{ userId: id }])
      })
    }
    expect(await web.workspace.count()).toBe(0)
    await expect(scoped(a, async () => { throw new Error("rollback") })).rejects.toThrow("rollback")
    expect(await web.userSetting.count()).toBe(0)
  })

  it("supports the conversation routes and scopes shared canvas writes to one visible document", async () => {
    const { withPersonalOrganization: scoped } = await import("../tenant")
    const { withDocumentAccess, canEditDocument } = await import("@/lib/collaboration/access")
    const conversations = await import("@/app/api/conversations/route")
    const messages = await import("@/app/api/conversations/[id]/messages/route")
    const url = "https://app.test/api/conversations"
    actor.id = a
    const res = await conversations.POST(new Request(url, { method: "POST" }))
    expect(res.status).toBe(201)
    const { id } = await res.json()
    const message = await messages.POST(new Request(url, {
      method: "POST", body: JSON.stringify({ role: "user", content: "hello" }),
    }), { params: Promise.resolve({ id }) })
    expect(message.status).toBe(201)
    const shared = await scoped(a, async tx => {
      const doc = await tx.document.create({ data: { conversationId: id } })
      await tx.document.create({ data: { conversationId: id } })
      await tx.documentEditor.create({ data: { userId: b, documentId: doc.id } })
      return doc.id
    })
    actor.id = b
    expect(await (await conversations.GET(new Request(url))).json()).toEqual([])
    expect(await scoped(b, tx => tx.message.count())).toBe(0)
    await withDocumentAccess(b, shared, async tx => {
      expect(await tx.document.findMany()).toMatchObject([{ id: shared }])
      expect(await tx.conversation.count()).toBe(0)
      expect(await tx.userBilling.count()).toBe(0)
      await tx.documentRevision.create({ data: { documentId: shared, actorId: b, version: 1, content: "" } })
      // The first replica seeds an existing Markdown revision via INSERT … ON CONFLICT.
      // This requires UPDATE(state), not a general right to rewrite history.
      const state = Buffer.from([0, 0])
      const seed = await tx.documentRevision.upsert({
        where: { documentId_version: { documentId: shared, version: 1 } },
        create: { documentId: shared, actorId: b, version: 1, content: "", state },
        update: { state },
      })
      expect(Array.from(seed.state ?? [])).toEqual([0, 0])
      const [acl] = await tx.$queryRaw<{ editable: boolean }[]>`
        SELECT has_column_privilege('"DocumentRevision"', 'content', 'UPDATE') AS editable
      `
      expect(acl.editable).toBe(false)
      const overwrite = await tx.documentRevision.updateMany({
        where: { id: seed.id }, data: { state: Buffer.from([1]) },
      })
      expect(overwrite.count).toBe(0)
      await tx.document.update({ where: { id: shared }, data: { version: 2, content: "shared" } })
    })
    expect(await scoped(a, tx => tx.documentRevision.count())).toBe(1)
    await scoped(a, tx => tx.documentEditor.deleteMany({ where: { documentId: shared } }))
    expect(await canEditDocument(b, shared)).toBe(false)
    expect(await web.document.count()).toBe(0)
  })

  it("lists only memberships and gates access to team workspaces by role", async () => {
    const { withOrganization } = await import("../rbac")
    const orgs = await import("@/app/api/organizations/route")
    const request = (data?: object) => new Request("https://app.test/api/organizations", {
      method: data ? "POST" : "GET", body: data ? JSON.stringify(data) : undefined,
    })
    actor.id = a
    const response = await orgs.POST(request({ name: "Shared" }))
    expect(response.status).toBe(201)
    const { id } = await response.json()
    expect((await orgs.PATCH(request({ organizationId: id, userId: b, role: "viewer" }))).status).toBe(200)
    actor.id = b
    const { organizations } = await (await orgs.GET(request())).json()
    expect(organizations.map((o: { organizationId: string }) => o.organizationId).sort()).toEqual([id, b].sort())
    expect(await withOrganization(b, id, "read", tx => tx.workspace.count())).toBe(1)
    await expect(withOrganization(b, id, "write", tx => tx.workspace.count())).rejects.toThrow("Forbidden")
    expect(await withOrganization(b, id, "read", tx => tx.userSetting.count())).toBe(0)
  })

  it("discovers queued library metadata and persists passages under the project owner only", async () => {
    const { withOrganization } = await import("../rbac")
    const doc = await withOrganization(a, a, "write", async tx => {
      const project = await tx.project.create({ data: { userId: a, name: "Library" } })
      return tx.libraryDocument.create({ data: { projectId: project.id, userId: a, title: "Paper" } })
    })
    expect(await worker.$queryRaw`SELECT id, "userId" FROM sk_document_queue WHERE id = ${doc.id}`)
      .toEqual([{ id: doc.id, userId: a }])
    const [grant] = await web.$queryRaw<{ readable: boolean }[]>`
      SELECT has_table_privilege('"DocumentIngestCheckpoint"', 'SELECT') AS readable
    `
    expect(grant.readable).toBe(false)
    await runAsWorker(async () => {
      const { withOrganization: work } = await import("../rbac")
      const { claimDocument, checkpointBatch, publishDocument } = await import("@/lib/document/ingest-store")
      const { inputHash } = await import("@/lib/document/ingest")
      const task = { id: doc.id, userId: a, ingestGeneration: doc.ingestGeneration }
      expect(await claimDocument({ ...task, userId: b })).toBeNull()
      expect(await claimDocument(task)).toMatchObject({ status: "processing" })
      const hash = inputHash("Passage")
      expect(await checkpointBatch(task, "mock", [hash], [Array(1536).fill(1)])).toBe(true)
      expect(await work(a, a, "read", tx => tx.documentIngestCheckpoint.count())).toBe(1)
      expect(await work(b, b, "read", tx => tx.documentIngestCheckpoint.count())).toBe(0)
      expect(await worker.documentIngestCheckpoint.count()).toBe(0)
      expect(await publishDocument(task, "mock", [hash], {
        title: "Paper", content: "Passage", sections: [], formulas: [],
        chunks: [{ text: "Passage", page: 1, sectionTitle: "Abstract" }],
      })).toBe(true)
      expect(await work(a, a, "read", tx => tx.documentIngestCheckpoint.count())).toBe(0)
    })
    expect(await withOrganization(a, a, "read", tx => tx.documentChunk.count())).toBe(1)
    expect(await withOrganization(b, b, "read", tx => tx.documentChunk.count())).toBe(0)
    expect(await worker.documentChunk.count()).toBe(0)
    await withOrganization(a, a, "write", tx => tx.project.delete({ where: { id: doc.projectId } }))
  })

  it("submits and replays as web, discovers and completes as worker with no unscoped job data", async () => {
    const { withPersonalOrganization: scoped } = await import("../tenant")
    const store = await import("@/lib/agent-job-store")
    const conversation = await scoped(a, tx => tx.conversation.create({ data: { userId: a } }))
    const job = await store.submitAgentJob(a, {
      userInput: "test", provider: { providerId: "openai", model: "test" },
      conversationId: conversation.id, assistantMessageId: randomUUID(),
    }, randomUUID())
    expect(await worker.agentJob.count()).toBe(0)
    expect(await worker.$queryRaw`SELECT id FROM sk_agent_queue WHERE id = ${job.id}`).toEqual([{ id: job.id }])
    await runAsWorker(async () => {
      const background = await import("@/lib/agent-job-store")
      expect(await background.claimAgentJob(job.id)).toMatchObject({ status: "running" })
      expect(await background.stageAgentJobResult(job.id, { final: "done", nodes: [], sources: [] }, 1)).toBe(true)
    })
    const { getAgentJobForUser } = await import("@/lib/agent-jobs")
    const beforeCommit = await getAgentJobForUser(job.id, a)
    expect(beforeCommit).toMatchObject({ status: "running", result: null })
    expect(beforeCommit).not.toHaveProperty("pendingResult")
    expect(await getAgentJobForUser(job.id, b)).toBeNull()
    expect(await store.readJobEvents(job.id, 0, a)).toEqual([])
    await runAsWorker(async () => {
      const background = await import("@/lib/agent-job-store")
      const done = await background.finishAgentJob(job.id, null, 1)
      expect(done?.type).toBe("done")
    })
    expect(await store.readJobEvents(job.id, 0, a)).toMatchObject([{ type: "done" }])
    expect(await store.getStreamJobStatus(job.id, b)).toBeNull()
    expect(await worker.agentJobEvent.count()).toBe(0)
  })
})
