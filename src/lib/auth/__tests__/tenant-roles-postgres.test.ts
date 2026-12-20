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
        chunks: [{ text: "Passage", pageBasis: "estimated", page: 1, sectionTitle: "Abstract" }],
      })).toBe(true)
      expect(await work(a, a, "read", tx => tx.documentIngestCheckpoint.count())).toBe(0)
    })
    expect(await withOrganization(a, a, "read", tx => tx.documentChunk.count())).toBe(1)
    expect(await withOrganization(b, b, "read", tx => tx.documentChunk.count())).toBe(0)
    expect(await worker.documentChunk.count()).toBe(0)
    await withOrganization(a, a, "write", tx => tx.project.delete({ where: { id: doc.projectId } }))
  })

  it("recovers incomplete uploads by id, deduplicates confirmation and bibliography, and isolates status pages", async () => {
    actor.id = a
    const { withOrganization: scope } = await import("../rbac")
    const { GET: list } = await import("@/app/api/documents/route")
    const { POST: upload } = await import("@/app/api/documents/upload-url/route")
    const { POST: ingest } = await import("@/app/api/documents/ingest/route")
    const store = await import("@/lib/storage/object-store")
    const queue = await import("@/lib/document/worker")
    const signUpload = vi.fn().mockResolvedValue("https://fixture.invalid/upload")
    const matches = vi.fn().mockRejectedValueOnce(new Error("not stored yet")).mockResolvedValue(true)
    const storage = vi.spyOn(store, "objectStore").mockReturnValue({ signUpload, matches, read: vi.fn(), delete: vi.fn() })
    const dispatch = vi.spyOn(queue, "enqueueDocuments").mockResolvedValue(undefined)
    const rate = await import("@/lib/rate-limit")
    const limit = vi.spyOn(rate, "enforceRateLimit").mockResolvedValue(null)
    const project = await scope(a, a, "write", tx => tx.project.create({ data: { userId: a, name: "Interruption" } }))
    const projectId = project.id
    const request = (data: unknown) => new Request("https://app.test", { method: "POST", body: JSON.stringify(data) })
    const page = (query = "") => list(new Request(`https://app.test/api/documents?projectId=${projectId}${query}`))
    const file = { projectId, filename: "fixture.txt", mimeType: "text/plain", size: 8 }
    const prior = { redis: process.env.REDIS_URL, hosting: process.env.PROJECT_FILE_HOSTING }
    try {
      vi.stubEnv("REDIS_URL", "redis://127.0.0.1:1")
      vi.stubEnv("PROJECT_FILE_HOSTING", "0")
      expect((await upload(request(file))).status).toBe(403)
      expect(signUpload).not.toHaveBeenCalled()
      vi.stubEnv("PROJECT_FILE_HOSTING", "1")
      const signed = await upload(request(file))
      expect(signed.status).toBe(200)
      const { id } = await signed.json()
      const pending = await page()
      expect(pending.headers.get("cache-control")).toContain("no-store")
      const info = await pending.json()
      expect(info).toMatchObject({ counts: { uploading: 1 }, items: [{ id, generation: 0, canConfirm: true }] })
      expect(JSON.stringify(info)).not.toMatch(/objectKey|manuscripts|fixture.invalid|uploadUrl|embedding|sourceKey|mimeType/)
      const confirm = (generation = 0) => ingest(request({ id, generation }))
      expect((await confirm()).status).toBe(409)
      expect(dispatch).not.toHaveBeenCalled()
      expect((await Promise.all([confirm(), confirm()])).every(r => r.ok)).toBe(true)
      expect((await confirm()).status).toBe(202)
      expect(dispatch).toHaveBeenCalledTimes(1)
      expect(dispatch.mock.calls[0][0]).toEqual([{ id, userId: a, ingestGeneration: 0 }])
      const reset = (ingestError: string, ingestGeneration: number) => scope(a, a, "write", tx =>
        tx.libraryDocument.update({ where: { id }, data: { status: "failed", ingestError, ingestGeneration } }))
      await reset("embedding_failed", 3)
      expect((await confirm()).status).toBe(409)
      const attempts = await Promise.all([confirm(3), confirm(3)])
      expect(attempts.some(r => r.ok)).toBe(true)
      expect(dispatch).toHaveBeenCalledTimes(2)
      expect(dispatch.mock.calls[1][0][0].ingestGeneration).toBe(4)
      await reset("invalid_source", 5)
      expect((await confirm(5)).status).toBe(422)
      expect((await (await page("&status=failed")).json()).items).toMatchObject([{ id, canRetry: false }])
      const batch = () => ingest(request({ projectId, bibliography: "10.1234/fixture 10.1234/FIXTURE 10.1234/other" }))
      expect(await (await batch()).json()).toMatchObject({ distinctValid: 2, inserted: 2, alreadyPresent: 0 })
      expect(await (await batch()).json()).toMatchObject({ distinctValid: 2, inserted: 0, alreadyPresent: 2 })
      expect(dispatch).toHaveBeenCalledTimes(3)
      const first = await (await page("&limit=1")).json()
      expect(first.counts).toEqual({ queued: 2, failed: 1 })
      const second = await (await page("&limit=2&cursor=" + first.nextCursor)).json()
      expect(second.nextCursor).toBeNull()
      expect(new Set([...first.items, ...second.items].map(row => row.id)).size).toBe(3)
      actor.id = b
      expect((await page()).status).toBe(404)
      expect((await confirm(5)).status).toBe(404)
      expect((await batch()).status).toBe(404)
    } finally {
      actor.id = a
      storage.mockRestore()
      dispatch.mockRestore()
      limit.mockRestore()
      vi.stubEnv("REDIS_URL", prior.redis)
      vi.stubEnv("PROJECT_FILE_HOSTING", prior.hosting)
      await scope(a, a, "write", tx => tx.project.delete({ where: { id: projectId } }))
    }
  })

  it("checks the organization again after external embedding, discards its late batch and reclaims locally", async () => {
    actor.id = a
    const { withOrganization: scope } = await import("../rbac")
    const setPolicy = (allowedProviders: string[]) => scope(a, a, "manage", tx =>
      tx.organization.update({ where: { id: a }, data: { allowedProviders } }))
    const doc = await scope(a, a, "write", async tx => {
      const project = await tx.project.create({ data: { userId: a, name: "Policy change" } })
      return tx.libraryDocument.create({ data: {
        projectId: project.id, userId: a, title: "Work", sourceKey: randomUUID(), content: "First batch",
      } })
    })
    const url = process.env.EMBEDDING_API_URL
    const remote = vi.fn(async () => {
      await setPolicy(["ollama"])
      return Response.json({ data: [{ index: 0, embedding: Array(1536).fill(1) }] })
    })
    try {
      vi.stubEnv("EMBEDDING_API_URL", "https://offline.invalid/vector")
      vi.stubGlobal("fetch", remote)
      await runAsWorker(async () => {
        const { withOrganization: work } = await import("../rbac")
        const { ingestDocument } = await import("@/lib/document/ingest")
        const { embeddingVersion } = await import("@/lib/retrieval/embedding-version")
        const task = { id: doc.id, userId: a, ingestGeneration: 0 }
        expect(await ingestDocument(task)).toMatchObject({ retry: { ingestGeneration: 1 } })
        const intermediate = await scope(a, a, "read", tx => tx.libraryDocument.findUniqueOrThrow({ where: { id: doc.id } }))
        expect(intermediate).toMatchObject({ ingestError: "policy_changed", status: "queued" })
        expect(await scope(a, a, "read", tx => tx.documentChunk.count({ where: { documentId: doc.id } }))).toBe(0)
        expect(await work(a, a, "read", tx => tx.documentIngestCheckpoint.count({ where: { documentId: doc.id } }))).toBe(0)
        await scope(a, a, "write", tx => tx.libraryDocument.update({ where: { id: doc.id }, data: { ingestRetryAt: null } }))
        expect(await ingestDocument({ ...task, ingestGeneration: 1 })).toBe("ready")
        const current = await scope(a, a, "read", tx => tx.libraryDocument.findUniqueOrThrow({ where: { id: doc.id }, include: { chunks: true } }))
        expect(current).toMatchObject({ embeddingVersion: embeddingVersion(true), chunks: [{ page: null, pageBasis: "unknown" }] })
        expect(remote).toHaveBeenCalledTimes(1)
      })
    } finally {
      vi.unstubAllGlobals()
      vi.stubEnv("EMBEDDING_API_URL", url)
      await setPolicy([])
      await scope(a, a, "write", tx => tx.project.delete({ where: { id: doc.projectId } }))
    }
  })

  it("submits and replays as web, discovers and completes as worker with no unscoped job data", async () => {
    const { withPersonalOrganization: scoped } = await import("../tenant")
    const store = await import("@/lib/agent-job-store")
    const conversation = await scoped(a, tx => tx.conversation.create({ data: { userId: a } }))
    const job = await store.submitAgentJob(a, {
      userInput: "test", provider: { providerId: "openai", model: "test" },
      conversationId: conversation.id, assistantMessageId: randomUUID(),
    }, randomUUID())
    const { GET: discover } = await import("@/app/api/conversations/[id]/jobs/route")
    expect(job).toMatchObject({ conversationId: conversation.id, assistantMessageId: expect.any(String) })
    const find = (filter: string) => discover(new Request("https://app.test/jobs?" + filter), { params: Promise.resolve({ id: conversation.id }) })
    actor.id = b
    expect((await find("")).status).toBe(404)
    expect((await find("cursor=" + job.id)).status).toBe(404)
    actor.id = a
    const jobs = await (await find("recoverable=1")).json()
    expect(jobs.items).toMatchObject([{ jobId: job.id, status: "pending", attempt: 1 }])
    expect(Object.keys(jobs.items[0]).sort()).toEqual([
      "afterSeq", "assistantMessageId", "attempt", "canResume", "eventSequence", "jobId", "provider", "status",
    ])
    expect((await (await find("assistantMessageId=missing")).json()).items).toEqual([])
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
  it("filters obsolete targets before pagination and keeps legacy receipts visible during backfill", async () => {
    actor.id = a
    const { withPersonalOrganization: scope } = await import("../tenant")
    const { GET } = await import("@/app/api/conversations/[id]/jobs/route")
    const prefix = randomUUID()
    const jobId = (i: number) => `${prefix}-${i.toString().padStart(3, "0")}`
    const assistantId = (i: number) => jobId(i) + "-reply"
    const id = await scope(a, async tx => {
      const conv = await tx.conversation.create({ data: { userId: a } })
      const other = await tx.conversation.create({ data: { userId: a } })
      await tx.message.createMany({ data: Array.from({ length: 26 }, (_, i) => ({
        id: assistantId(i), conversationId: i === 24 ? other.id : conv.id,
        role: i === 23 ? "user" : "assistant", content: "synthetic",
      })) })
      await tx.agentJob.createMany({ data: Array.from({ length: 50 }, (_, i) => ({
        id: jobId(i), input: "private question", userId: a,
        ...(i % 2 ? { conversationId: conv.id, assistantMessageId: assistantId(i) } : {}),
        executionDeadline: new Date(), createdAt: new Date("2026-06-01T00:00:00Z"),
        status: i === 2 ? "error" as const : "done" as const,
        provider: { providerId: i === 25 ? "other" : "openai", model: "gpt-4o", extra: "private route" },
        runConfig: { conversationId: conv.id, assistantMessageId: assistantId(i),
          chatHistory: [{ role: "user", content: "private history" }], inference: { maxTokens: 512 } },
      })) })
      return conv.id
    })
    const get = (params = "") => GET(new Request("https://app.test/jobs?" + params), { params: Promise.resolve({ id }) })
    const first = await get()
    expect(first.headers.get("Cache-Control")).toContain("no-store")
    const page = await first.json()
    const order = Array.from({ length: 23 }, (_, i) => jobId(22 - i))
    expect(page.items.map((j: { jobId: string }) => j.jobId)).toEqual(order.slice(0, 20))
    expect(page.nextCursor).toBe(jobId(3))
    expect(JSON.stringify(page)).not.toContain("private")
    const tail = await (await get("cursor=" + page.nextCursor)).json()
    expect(tail.items.map((j: { jobId: string }) => j.jobId)).toEqual(order.slice(20))
    expect(tail.nextCursor).toBeNull()
    for (const i of [23, 24, 25, 49]) {
      expect((await get("cursor=" + jobId(i))).status).toBe(404)
      expect((await (await get("assistantMessageId=" + assistantId(i))).json()).items).toEqual([])
    }
    for (const params of ["assistantMessageId=", "cursor=", "cursor=%20", "status=obsolete", "recoverable=x"]) {
      expect((await get(params)).status).toBe(400)
    }
    const { readFileSync } = await import("node:fs")
    const fill = readFileSync("scripts/ops/backfill-job-targets.sql", "utf8")
    const audit = readFileSync("scripts/ops/reconcile-job-targets.sql", "utf8")
    type Inventory = { scoped: boolean; projected: bigint; unmatched: bigint; eligible: bigint; standalone: bigint }
    const inventory = () => scope(a, tx => tx.$queryRawUnsafe<Inventory[]>(audit).then(rows => rows[0]))
    const backfill = (userId: string) => scope(userId, tx => tx.$queryRawUnsafe<{ filled: number }[]>(fill))
    const before = await inventory()
    expect(before).toMatchObject({ scoped: true, eligible: 12n })
    expect(before.unmatched).toBeGreaterThanOrEqual(13n)
    expect(await web.$queryRawUnsafe(audit)).toMatchObject([{ scoped: false }])
    expect(await web.$queryRawUnsafe(fill)).toEqual([{ filled: 0 }])
    expect(await backfill(b)).toEqual([{ filled: 0 }])
    expect(await backfill(a)).toEqual([{ filled: 12 }])
    expect(await backfill(a)).toEqual([{ filled: 0 }])
    expect(await inventory()).toEqual({ ...before, projected: before.projected + 12n, eligible: 0n })
    expect(await (await get()).json()).toEqual(page)
    expect(await (await get("cursor=" + page.nextCursor)).json()).toEqual(tail)
    await expect(scope(a, tx => tx.agentJob.update({
      where: { id: jobId(2) }, data: { assistantMessageId: assistantId(6) },
    }))).rejects.toThrow(/AgentJob_target_matches_config|constraint/i)
    vi.stubEnv("SCHOLAR_HOSTED_MODE", "1")
    try {
      const singleton = await (await get("recoverable=1")).json()
      expect(singleton.items).toHaveLength(1)
      expect(singleton.items[0]).toMatchObject({ jobId: jobId(2), canResume: true,
        reservation: { attempt: 2, maxOutputTokens: 512, providerId: "openai", model: "gpt-4o" } })
      expect(JSON.stringify(singleton)).not.toContain("private")
    } finally { vi.stubEnv("SCHOLAR_HOSTED_MODE", "0") }
  })

  it("keeps both deletion paths closed while awaiting approval or settlement and rejects orphaned retries", async () => {
    actor.id = a
    const { withPersonalOrganization: scope } = await import("../tenant")
    const store = await import("@/lib/agent-job-store")
    const { DELETE: erase } = await import("@/app/api/conversations/[id]/route")
    const { DELETE: clear } = await import("@/app/api/conversations/[id]/messages/route")
    for (const stage of ["approval", "staged"] as const) {
      const { id } = await scope(a, tx => tx.conversation.create({ data: { userId: a } }))
      const params = Promise.resolve({ id })
      const req = () => new Request("http://localhost/api/conversations/" + id, { method: "DELETE" })
      const input = {
        userInput: "synthetic deletion " + stage, provider: { providerId: "openai" as const, model: "gpt-4o" },
        conversationId: id, assistantMessageId: randomUUID(), userMessageId: randomUUID(),
      }
      const job = await store.submitAgentJob(a, input, null)
      await runAsWorker(async () => {
        const workerStore = await import("@/lib/agent-job-store")
        await workerStore.claimAgentJob(job.id, 1)
        if (stage === "approval") {
          const { suspendForApproval } = await import("@/lib/agent-intervention")
          expect(await suspendForApproval(job.id, a, 1, "approval", {
            sessionId: job.id, nodeId: "chair", status: "pending_approval", reason: "fixture",
          })).toBeTruthy()
        } else {
          expect(await workerStore.stageAgentJobResult(job.id, { final: "final response", nodes: [], sources: [] }, 1)).toBe(true)
        }
      })
      for (const remove of [clear, erase]) {
        const res = await remove(req(), { params })
        expect(res.status).toBe(409)
        expect(await res.json()).toMatchObject({ code: "ACTIVE_CONVERSATION_JOBS", count: 1 })
      }
      expect(await scope(a, tx => tx.message.count({ where: { conversationId: id } }))).toBe(2)
      if (stage === "approval") {
        await scope(a, tx => tx.agentJob.update({ where: { id: job.id }, data: { executionDeadline: new Date(0) } }))
        expect(await store.getStreamJobStatus(job.id, a)).toMatchObject({ status: "error" })
        expect((await clear(req(), { params })).status).toBe(204)
        await expect(store.resumeAgentJob(job.id, a, 1)).rejects.toMatchObject({ status: 409 })
        expect(await store.getStreamJobStatus(job.id, a)).toMatchObject({ executionAttempt: 1 })
      } else {
        await runAsWorker(async () => {
          const workerStore = await import("@/lib/agent-job-store")
          expect((await workerStore.finishAgentJob(job.id, null, 1))?.type).toBe("done")
        })
      }
      expect((await erase(req(), { params })).status).toBe(204)
      await expect(store.submitAgentJob(a, { ...input, assistantMessageId: randomUUID() }, null)).rejects.toMatchObject({ status: 404 })
    }
  })

  it("keeps metered calls, credits and multiple attempts isolated when one job exceeds 100 audit entries", async () => {
    const { withPersonalOrganization: scope } = await import("../tenant")
    const { getUserBillingMetrics } = await import("@/lib/billing/billing-metrics")
    const { creditBalance, reserveJobCredits, settleJobCredits } = await import("@/lib/billing/ledger")
    const { recordTokenUsage } = await import("@/lib/billing/token-audit")
    const userId = randomUUID()
    ids.push(userId)
    await web.user.create({ data: { id: userId } })
    await creditBalance({ userId, type: "grant", idempotencyKey: randomUUID(), amountMicroUsd: 2000000n })
    const ref = { userId, jobId: "a-" + userId, executionAttempt: 1 }
    const same = new Date("2026-10-05T00:00:00Z")
    const row = { ...ref, createdAt: same, modelUsed: "gpt-4o-mini", measurement: "reported",
      canonicalModel: "gpt-4o-mini", priceVersion: "fixture", priceSource: "exact", inputTokens: 1000, outputTokens: 500,
      calculatedCostMicroUsd: 450n, calculatedCost: 0.00045 }
    await scope(userId, tx => tx.tokenAuditLog.createMany({ data: [
      ...Array.from({ length: 101 }, (_, i) => ({ ...row, ttftMs: i + 1 })),
      { ...row, jobId: "b-" + userId }, { ...row, jobId: "c-" + userId, measurement: "missing",
        calculatedCostMicroUsd: 0n, calculatedCost: 0, inputTokens: 0, outputTokens: 0 },
      { ...row, jobId: "d-" + userId, createdAt: new Date(0) },
    ] }))
    await scope(b, tx => tx.tokenAuditLog.create({ data: { ...row, userId: b, calculatedCostMicroUsd: 900000n } }))
    const pending = randomUUID()
    await runAsWorker(async () => {
      const { withPersonalOrganization: scoped } = await import("../tenant")
      await scoped(userId, tx => tx.providerCall.create({ data: {
        id: pending, ...ref, role: "planner", provider: "openai", model: "gpt-4o-mini",
      } }))
      expect(await scoped(b, tx => tx.providerCall.count({ where: { id: pending } }))).toBe(0)
      expect(await worker.providerCall.count()).toBe(0)
      await expect(worker.paymentIntent.count()).rejects.toThrow()
    })
    expect(await getUserBillingMetrics(userId)).toMatchObject({
      unconfirmedCalls: 1, recentJobs: [
        { jobId: ref.jobId, ttftMs: 1, usageMicroUsd: null, settledMicroUsd: null,
          measurementState: "review", unconfirmedCalls: 1,
          attempts: [{ executionAttempt: 1, measurementState: "review", unconfirmedCalls: 1 }] },
        { jobId: "b-" + userId, usageMicroUsd: "450" },
        { jobId: "c-" + userId, usageMicroUsd: null, measurementState: "review" },
      ],
    })
    await reserveJobCredits({ ...ref, estimatedMicroUsd: 50000n, idempotencyKey: randomUUID() })
    await settleJobCredits({ ...ref, actualMicroUsd: 45450n, idempotencyKey: randomUUID() })
    const late = { ...ref, callId: pending, idempotencyKey: "call:" + pending, modelUsed: "gpt-4o-mini",
      inputTokens: 1000, outputTokens: 500, outcome: "complete" as const }
    await Promise.all([recordTokenUsage(late), recordTokenUsage(late)])
    await expect(recordTokenUsage({ ...late, outputTokens: 1 })).rejects.toThrow("UsageIdempotencyConflict")
    const second = { ...ref, executionAttempt: 2 }
    await reserveJobCredits({ ...second, estimatedMicroUsd: 5000n, idempotencyKey: randomUUID() })
    await recordTokenUsage({ ...second, modelUsed: "gpt-4o", inputTokens: 100, outputTokens: 50, idempotencyKey: randomUUID() })
    await recordTokenUsage({ ...second, modelUsed: "gpt-4o-mini", inputTokens: 1500, outputTokens: 0,
      measurement: "total_only", idempotencyKey: randomUUID() })
    expect((await getUserBillingMetrics(userId)).recentJobs[0]).toMatchObject({
      settledAttemptCount: 1, attemptCount: 2, settledMicroUsd: "45900",
      attempts: [{ settledMicroUsd: "45900" }, { settledMicroUsd: null }],
    })
    await scope(userId, async tx => {
      const { settleRecordedJobUsage, lockBillingAccount } = await import("@/lib/billing/ledger")
      await lockBillingAccount(tx, userId)
      await settleRecordedJobUsage(tx, second, "done")
      const actual = await tx.tokenAuditLog.aggregate({ where: { userId, jobId: ref.jobId }, _sum: { calculatedCostMicroUsd: true } })
      expect(actual._sum.calculatedCostMicroUsd).toBe(46650n)
      expect(await tx.userBilling.findUnique({ where: { userId } })).toMatchObject({ balanceMicroUsd: 1953350n, heldMicroUsd: 0n })
    })
    const { readFileSync } = await import("node:fs")
    const sql = readFileSync("scripts/ops/reconcile-billing.sql", "utf8")
    // Fixed checked-in SQL, no interpolation of tenant or user input.
    const check = () => scope(userId, tx => tx.$queryRawUnsafe<Record<string, unknown>[]>(sql))
    const [totals] = await check()
    expect(totals).toMatchObject({
      account_present: true, invalid_holds: 0n, orphan_holds: 0n, charge_mismatches: 0n,
      unconfirmed_calls: 0n, payments_to_review: 0n,
    })
    expect(String(totals.balance_difference)).toBe("0")
    expect(String(totals.hold_difference)).toBe("0")
    expect(String(totals.review_rows)).toBe("2")
    expect(await web.$queryRawUnsafe(sql)).toMatchObject([{ account_present: false, balance_difference: null }])
    const metrics = await getUserBillingMetrics(userId)
    expect(metrics.unconfirmedCalls).toBe(0)
    const misbound = randomUUID()
    const noJob = randomUUID()
    await runAsWorker(async () => {
      const { withPersonalOrganization: scoped } = await import("../tenant")
      const call = { userId, role: "planner", provider: "openai", model: row.modelUsed }
      await scoped(userId, tx => tx.providerCall.createMany({ data: [
        { ...call, id: misbound, ...ref }, { ...call, id: noJob },
      ] }))
    })
    await scope(userId, tx => tx.tokenAuditLog.createMany({ data: [
      { ...row, callId: misbound, executionAttempt: 7 },
      { ...row, callId: noJob, jobId: null, executionAttempt: null },
    ] }))
    expect(await getUserBillingMetrics(userId)).toMatchObject({
      unconfirmedCalls: 1,
      recentJobs: [expect.objectContaining({
        jobId: ref.jobId, measurementState: "review", unconfirmedCalls: 1, usageMicroUsd: null,
        attempts: expect.arrayContaining([expect.objectContaining({
          executionAttempt: 1, measurementState: "review", unconfirmedCalls: 1,
        })]),
      }), expect.anything(), expect.anything()],
    })
    expect(await check()).toMatchObject([{ unconfirmed_calls: 1n }])
    expect(metrics.recentJobs[0]).toMatchObject({
      attemptCount: 2, modelCount: 2, usageMicroUsd: "46875", settledMicroUsd: "46650", measurementState: "estimated",
      attempts: [{ executionAttempt: 1, settledMicroUsd: "45900" }, { executionAttempt: 2, settledMicroUsd: "750" }],
    })
  })

  it("keeps a missing receipt visible even before the first audit or in a later unmetered attempt", async () => {
    const { withPersonalOrganization: scope } = await import("../tenant")
    const { getUserBillingMetrics } = await import("@/lib/billing/billing-metrics")
    const userId = randomUUID()
    ids.push(userId)
    await web.user.create({ data: { id: userId } })
    const jobId = "receipts-" + userId
    const call = { userId, role: "planner", provider: "openai", model: "gpt-4o-mini" }
    expect(await getUserBillingMetrics(userId)).toMatchObject({ unconfirmedCalls: 0, recentJobs: [] })
    await runAsWorker(async () => {
      const { withPersonalOrganization: scoped } = await import("../tenant")
      await scoped(userId, tx => tx.providerCall.createMany({ data: [
        { ...call, id: randomUUID(), jobId, executionAttempt: 2 },
        { ...call, id: randomUUID(), jobId, executionAttempt: 2, model: "gpt-4o" },
        { ...call, id: randomUUID() },
      ] }))
    })
    expect(await getUserBillingMetrics(userId)).toMatchObject({ unconfirmedCalls: 3, recentJobs: [] })
    await scope(userId, tx => tx.tokenAuditLog.create({ data: {
      userId, jobId, executionAttempt: 1, modelUsed: "gpt-4o-mini", measurement: "reported",
      calculatedCostMicroUsd: 150n, inputTokens: 1000, priceVersion: "fixture", priceSource: "exact",
    } }))
    expect(await getUserBillingMetrics(userId)).toMatchObject({
      unconfirmedCalls: 3, recentJobs: [{
        jobId, measurementState: "review", unconfirmedCalls: 2, usageMicroUsd: null,
        attemptCount: 2, modelCount: 2, modelUsed: "gpt-4o-mini",
        attempts: [
          { executionAttempt: 1, measurementState: "confirmed", usageMicroUsd: "150", unconfirmedCalls: 0 },
          { executionAttempt: 2, measurementState: "review", usageMicroUsd: null, unconfirmedCalls: 2 },
        ],
      }],
    })
  })

  it("serializes checkout, duplicate paid callbacks and erasure without recreating an account", async () => {
    const { beginPayment, bindPayment } = await import("@/lib/billing/payment-intent")
    const { recordPaymentTopup } = await import("@/lib/billing/ledger")
    const { ensureUserBilling } = await import("@/lib/billing/token-audit")
    const { eraseAccount } = await import("@/lib/auth/privacy")
    const { withPersonalOrganization: scope } = await import("../tenant")
    const userId = randomUUID()
    ids.push(userId)
    await web.user.create({ data: { id: userId } })
    await ensureUserBilling(userId)
    const key = randomUUID()
    const amountMicroUsd = 5000000n
    const [first, other] = await Promise.all([beginPayment(userId, key, amountMicroUsd), beginPayment(userId, key, amountMicroUsd)])
    expect(first?.id).toBeTruthy()
    expect(other?.id).toBe(first!.id)
    expect(await beginPayment(userId, key, amountMicroUsd + 1n)).toBeNull()
    expect(await scope(b, tx => tx.paymentIntent.count({ where: { id: first!.id } }))).toBe(0)
    const payment = { provider: "stripe" as const, eventId: "evt_" + randomUUID(), sessionId: "cs_" + randomUUID(),
      intentId: first!.id, userId, amountMicroUsd }
    expect(await bindPayment(userId, first!.id, payment.sessionId)).toBe(true)
    const req = new Request("https://example.test/api/account", { method: "DELETE" })
    await expect(eraseAccount(userId, req)).rejects.toThrow("PaymentReviewPending")
    expect(await beginPayment(userId, randomUUID(), amountMicroUsd)).toBeNull()
    await expect(recordPaymentTopup({ ...payment, amountMicroUsd: 1n })).rejects.toThrow("PaymentIntentMismatch")
    await Promise.all([recordPaymentTopup(payment), recordPaymentTopup({ ...payment, eventId: "evt_" + randomUUID() })])
    expect(await scope(userId, tx => tx.userBilling.findUnique({ where: { userId } }))).toMatchObject({ balanceMicroUsd: amountMicroUsd })
    expect(await eraseAccount(userId, req)).toBe(0)
    const delayed = { ...payment, eventId: "evt_" + randomUUID(), sessionId: "cs_" + randomUUID(), intentId: undefined }
    await recordPaymentTopup(delayed)
    expect(await web.user.findUnique({ where: { id: userId } })).toBeNull()
    expect(await scope(userId, tx => tx.userBilling.count())).toBe(0)
    expect(await scope(userId, tx => tx.paymentIntent.count({ where: { status: "quarantined" } }))).toBe(1)
  })


  it("prevents cross-actor backup continuation and replays one committed entry without touching the original", async () => {
    actor.id = a
    const { withPersonalOrganization: scope } = await import("../tenant")
    const { POST } = await import("@/app/api/conversations/import/route")
    const original = await scope(a, tx => tx.conversation.create({
      data: { userId: a, title: "before", messages: { create: { role: "user", content: "keep" } } },
      include: { messages: true },
    }))
    const batch = randomUUID()
    const body = { batch, expectedActor: a, index: 0, isPinned: true, title: "restored",
      messages: [{ role: "user", content: "first" }, { role: "assistant", content: "new", sources: [{ url: "https://example.org/1", title: "Synthetic" }] }] }
    const submit = (changes: object = {}) => POST(new Request("https://app.test/api/conversations/import", {
      method: "POST", body: JSON.stringify({ ...body, ...changes }),
    }))
    const results = await Promise.all([submit(), submit()])
    expect(results.map(r => r.status).sort()).toEqual([200, 201])
    const [left, right] = await Promise.all(results.map(r => r.json()))
    expect(left.id).toBe(right.id)
    expect(left.id).not.toBe(original.id)
    expect((await submit({ title: "mismatch" })).status).toBe(409)
    expect((await submit({ index: 1, messages: [...body.messages, { role: "user", content: "bad", sources: [{}] }] })).status).toBe(400)
    const count = () => scope(a, tx => tx.conversation.count({ where: { importReceipt: { startsWith: batch } } }))
    expect(await count()).toBe(1)
    actor.id = b
    expect((await submit({ index: 1 })).status).toBe(409)
    actor.id = a
    expect((await submit()).status).toBe(200)
    expect((await submit({ index: 1 })).status).toBe(201)
    expect(await count()).toBe(2)
    const read = (conversationId: string) => scope(a, tx => tx.message.findMany({ where: { conversationId }, orderBy: { createdAt: "asc" } }))
    expect(await read(original.id)).toEqual(original.messages)
    const restored = await read(left.id)
    expect(restored.map(item => item.content)).toEqual(["first", "new"])
    expect(restored[1].metadata).toMatchObject({ sources: [{ title: "Synthetic" }] })
    expect(restored[0].id).not.toBe(original.messages[0].id)
  })

  it("counts only owned revision anomalies and never overwrites divergent historical text", async () => {
    const { withPersonalOrganization: scope } = await import("../tenant")
    const { PATCH, GET } = await import("@/app/api/conversations/[id]/documents/[docId]/route")
    const { readFileSync } = await import("node:fs")
    const owner = randomUUID()
    ids.push(owner)
    await web.user.create({ data: { id: owner } })
    actor.id = owner
    const c = await scope(owner, tx => tx.conversation.create({ data: { userId: owner } }))
    const fixture = async (version: number, revisions: [number, string, boolean][]) => scope(owner, tx =>
      tx.document.create({ data: {
        conversationId: c.id, content: "original", version,
        revisions: { create: revisions.map(([version, content, snapshot]) => ({
          actorId: owner, version, content, state: snapshot ? Buffer.from([0, 0]) : null,
        })) },
      } }))
    await fixture(1, [])
    const plain = await fixture(1, [[1, "original", false]])
    const shared = await fixture(1, [[1, "original", true]])
    const gap = await fixture(2, [[1, "old", true]])
    const mismatch = await fixture(1, [[1, "different", false]])
    const missing = await fixture(2, [[1, "previous", true], [2, "original", false]])
    const review = (docId: string) => GET(new Request("https://app.test/document?review=1"), {
      params: Promise.resolve({ id: c.id, docId }),
    })
    const patch = (docId: string, baseVersion: number) => PATCH(new Request("https://app.test/document", {
      method: "PATCH", body: JSON.stringify({ baseVersion, content: "next" }),
    }), { params: Promise.resolve({ id: c.id, docId }) })
    expect(await (await patch(shared.id, 1)).json()).toMatchObject({ code: "COLLAB_REQUIRED" })
    expect(await (await patch(mismatch.id, 1)).json()).toMatchObject({ code: "REVISION_REVIEW_REQUIRED" })
    expect((await patch(gap.id, 2)).status).toBe(409)
    expect((await patch(missing.id, 2)).status).toBe(409)
    expect((await patch(plain.id, 1)).status).toBe(200)
    const response = await review(mismatch.id)
    expect(response.headers.get("cache-control")).toContain("no-store")
    expect(await response.json()).toEqual({
      version: 1, content: "original", revisionVersion: 1, revisionContent: "different",
      snapshot: false, mode: "content_mismatch",
    })
    expect(await (await review(plain.id)).json()).toMatchObject({
      version: 2, revisionVersion: 2, content: "next", revisionContent: "next", mode: "plain",
    })
    expect(await (await review(missing.id)).json()).toMatchObject({ mode: "missing_snapshot" })
    expect(await (await review(gap.id)).json()).toMatchObject({ mode: "version_gap" })
    actor.id = b
    expect((await review(mismatch.id)).status).toBe(404)
    const sql = readFileSync("scripts/ops/reconcile-canvas.sql", "utf8")
    const [summary] = await scope(owner, tx => tx.$queryRawUnsafe<Record<string, unknown>[]>(sql))
    expect(summary).toEqual({
      scoped: true, plain: 2n, collaborative: 1n, version_gap: 1n,
      content_mismatch: 1n, missing_snapshot: 1n,
    })
    const [empty] = await web.$queryRawUnsafe<Record<string, unknown>[]>(sql)
    expect(empty).toEqual({
      scoped: false, plain: 0n, collaborative: 0n, version_gap: 0n,
      content_mismatch: 0n, missing_snapshot: 0n,
    })
  })

  it("serializes document versions, locks out ordinary writes after sharing, and preserves the revision in an owner-only copy", async () => {
    actor.id = a
    const { withPersonalOrganization: scope } = await import("../tenant")
    const { PATCH } = await import("@/app/api/conversations/[id]/documents/[docId]/route")
    const { POST: copy } = await import("@/app/api/collaboration/[id]/copy/route")
    const { GET: history } = await import("@/app/api/collaboration/[id]/route")
    const c = await scope(a, tx => tx.conversation.create({ data: { userId: a } }))
    const doc = await scope(a, tx => tx.document.create({ data: { conversationId: c.id, content: "v1", title: "paper" } }))
    const url = "https://app.test/api/collaboration/" + doc.id
    const context = { params: Promise.resolve({ id: doc.id }) }
    const patch = (content: string, baseVersion?: number) => PATCH(new Request(url, {
      method: "PATCH", body: JSON.stringify({ content, baseVersion }),
    }), { params: Promise.resolve({ id: c.id, docId: doc.id }) })
    expect((await patch("absent")).status).toBe(428)
    const pair = await Promise.all([patch("A", 1), patch("B", 1)])
    expect(pair.map(r => r.status).sort()).toEqual([200, 409])
    const winner = await pair.find(r => r.ok)!.json()
    expect(winner.version).toBe(2)
    const Y = await import("yjs")
    const { getSchema } = await import("@tiptap/core")
    const { sharedExtensions } = await import("@/lib/collaboration/extensions")
    const { prosemirrorJSONToYDoc, yDocToProsemirrorJSON } = await import("@tiptap/y-tiptap")
    const paragraph = { type: "paragraph", content: [
      { type: "text", text: winner.content, marks: [{ type: "comment", attrs: { note: "revision note" } }] },
      { type: "text", text: " $x^2$" },
    ] }
    const source = prosemirrorJSONToYDoc(getSchema(sharedExtensions()), { type: "doc", content: [
      paragraph, { type: "table", content: [{ type: "tableRow", content: [{ type: "tableCell", content: [paragraph] }] }] },
    ] }, "default")
    const state = Buffer.from(Y.encodeStateAsUpdate(source))
    const original = yDocToProsemirrorJSON(source, "default")
    source.destroy()
    await scope(a, async tx => {
      await tx.documentRevision.create({ data: { documentId: doc.id, version: 2, content: winner.content, actorId: a, state } })
      await tx.documentEditor.create({ data: { userId: b, documentId: doc.id } })
      await tx.document.update({ where: { id: doc.id }, data: { version: 3, content: "later edit" } })
    })
    expect(await (await patch("blocked", 3)).json()).toMatchObject({ code: "REVISION_REVIEW_REQUIRED" })
    const draftId = randomUUID()
    const clone = () => copy(new Request(url + "/copy", { method: "POST", body: JSON.stringify({ version: 2, draftId }) }), context)
    const inspect = () => history(new Request(url + "?view=revision&version=2"), context)
    actor.id = b
    expect((await inspect()).status).toBe(200)
    expect((await clone()).status).toBe(404)
    await scope(a, tx => tx.documentEditor.deleteMany({ where: { documentId: doc.id } }))
    expect((await inspect()).status).toBe(404)
    actor.id = a
    const copied = await (await clone()).json()
    expect(copied).toMatchObject({ withSnapshot: true, conversationId: c.id })
    expect((await (await clone()).json()).id).toBe(copied.id)
    const snapshot = await scope(a, tx => tx.documentRevision.findFirstOrThrow({ where: { documentId: copied.id } }))
    expect(Array.from(snapshot.state ?? [])).toEqual(Array.from(state))
    const restored = new Y.Doc()
    Y.applyUpdate(restored, snapshot.state!)
    const richText = yDocToProsemirrorJSON(restored, "default")
    expect(richText).toEqual(original)
    expect(JSON.stringify(richText)).toContain("revision note")
    expect(JSON.stringify(richText)).toContain("$x^2$")
    expect(JSON.stringify(richText)).toContain("tableCell")
    restored.destroy()
    expect(snapshot).toMatchObject({ version: 1, content: winner.content })
    expect(await scope(a, tx => tx.document.findUnique({ where: { id: doc.id } }))).toMatchObject({ version: 3, content: "later edit" })
    expect(await scope(a, tx => tx.documentEditor.count({ where: { documentId: copied.id } }))).toBe(0)
  })

  it("checks the ordered passage again on resume and staged publication without repeating a provider call", async () => {
    const { withPersonalOrganization: scope } = await import("../tenant")
    const store = await import("@/lib/agent-job-store")
    const { describeProjectEvidence } = await import("@/lib/retrieval/evidence-checkpoint")
    const c = await scope(a, tx => tx.conversation.create({ data: { userId: a } }))
    const project = await scope(a, tx => tx.project.create({ data: { userId: a, name: "Manuscript" } }))
    const projectId = project.id
    const doc = await scope(a, tx => tx.libraryDocument.create({ data: {
      projectId, userId: a, title: "Fixture", status: "ready", embeddingVersion: "synthetic",
    } }))
    const chunkId = randomUUID()
    const text = "Synthetic excerpt"
    const manifest = { schema: 1, packingVersion: 1, projectId, mode: "fts-only", ordered: [describeProjectEvidence({
      source_id: "1", documentId: doc.id, chunkId, title: "Fixture", url: "unused", snippet: text,
      page: null, pageBasis: null, sectionTitle: null, bbox: null, embeddingVersion: "synthetic",
    })] }
    const create = () => store.submitAgentJob(a, {
      projectId, conversationId: c.id, assistantMessageId: randomUUID(), provider: { providerId: "openai", model: "test" }, userInput: "fixture",
    }, randomUUID())
    const good = await create()
    const resumable = await create()
    const late = await create()
    await runAsWorker(async () => {
      const { withPersonalOrganization } = await import("../tenant")
      await withPersonalOrganization(a, tx => tx.documentChunk.create({ data: { id: chunkId, documentId: doc.id, ordinal: 0, text } }))
      const workerStore = await import("@/lib/agent-job-store")
      const step = { stepKey: "project_evidence:v1", nodeType: "project_evidence" }
      for (const { id } of [good, resumable, late]) {
        expect(await workerStore.claimAgentJob(id)).toMatchObject({ status: "running" })
        expect(await workerStore.upsertJobStepWithVersion(id, 1, null, { ...step, status: "running" })).toBe(1)
        expect(await workerStore.upsertJobStepWithVersion(id, 1, 1, { ...step, status: "done", output: manifest })).toBe(2)
        if (id === resumable.id) await workerStore.failStreamJob(id, "AgentJobExecutionFailed", 1)
        else expect(await workerStore.stageAgentJobResult(id, { final: "fixture response " + id, nodes: [], sources: [] }, 1)).toBe(true)
      }
      expect((await workerStore.finishAgentJob(good.id, null, 1))?.type).toBe("done")
    })
    await scope(a, tx => tx.libraryDocument.update({ where: { id: doc.id }, data: { title: "changed" } }))
    await expect(store.resumeAgentJob(resumable.id, a, 1)).rejects.toThrow("EvidenceChanged")
    await runAsWorker(async () => {
      const background = await import("@/lib/agent-job-store")
      expect(await background.finishAgentJob(late.id, null, 1)).toMatchObject({ type: "error", payload: { message: "EvidenceChanged" } })
      expect(await background.finishAgentJob(late.id, null, 1)).toBeNull()
    })
    const read = (id: string) => scope(a, tx => tx.agentJob.findUniqueOrThrow({ where: { id } }))
    expect(await read(late.id)).toMatchObject({ status: "error", quotaHoldTokens: 0, pendingResult: null, result: null })
    expect(await read(resumable.id)).toMatchObject({ executionAttempt: 1, quotaHoldTokens: 0 })
    expect(await scope(a, tx => tx.message.count({ where: { conversationId: c.id, content: { contains: late.id } } }))).toBe(0)
    await scope(a, tx => tx.project.delete({ where: { id: projectId } }))
  })

})
