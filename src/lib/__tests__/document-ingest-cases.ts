import { randomUUID } from "node:crypto"
import { spawn } from "node:child_process"
import { once } from "node:events"
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest"
import { embeddingVersion } from "@/lib/retrieval/embedding-version"
import type { DocumentTask } from "@/lib/document/ingest-store"

const session = vi.hoisted(() => vi.fn<() => Promise<string>>())
vi.mock("@/lib/auth-user", () => ({ resolveUserIdFromRequest: session }))
vi.mock("@/lib/rate-limit", () => ({ enforceRateLimit: async () => null }))

const redisUrl = process.env.SCHOLAR_TEST_REDIS_URL!
const vector = Array(1536).fill(1)
const response = (n: number) => Response.json({
  data: Array.from({ length: n }, (_, index) => ({ index, embedding: vector })),
})

describe.runIf(process.env.SCHOLAR_TEST_JOB_DB === "1" && !!redisUrl)("document worker durability", () => {
  let prisma: typeof import("@/lib/prisma").prisma
  let queue: typeof import("@/lib/document/worker")
  let store: typeof import("@/lib/document/ingest-store")
  let worker: ReturnType<typeof queue.startDocumentWorker> | undefined
  let task: DocumentTask
  let userId: string
  let projectId: string
  const calls: string[][] = []
  let provider: (n: number) => Promise<Response>

  beforeEach(async () => {
    userId = randomUUID()
    session.mockResolvedValue(userId)
    vi.stubEnv("REDIS_URL", redisUrl)
    vi.stubEnv("EMBEDDING_API_URL", "https://model.invalid/embeddings")
    vi.stubEnv("EMBEDDING_API_KEY", "")
    vi.stubEnv("EMBEDDING_MODEL_VERSION", "revision-A")
    calls.length = 0
    provider = async n => response(n)
    vi.stubGlobal("fetch", async (url: string, init: RequestInit) => {
      expect(url).toBe("https://model.invalid/embeddings")
      const { input } = JSON.parse(String(init.body)) as { input: string[] }
      calls.push(input)
      return provider(input.length)
    })
    prisma = (await import("@/lib/prisma")).prisma
    queue = await import("@/lib/document/worker")
    store = await import("@/lib/document/ingest-store")
    await prisma.user.create({ data: { id: userId } })
    projectId = (await prisma.project.create({ data: { userId, name: "Fixture" } })).id
  })

  afterEach(async () => {
    await worker?.close()
    worker = undefined
    await queue.closeDocumentQueue()
    await prisma.project.deleteMany({ where: { id: projectId } })
    await prisma.user.deleteMany({ where: { id: userId } })
    vi.unstubAllGlobals()
    vi.unstubAllEnvs()
  })

  async function create(blocks: number) {
    // Each block is 1,600 characters. The title and newline add one trailing passage.
    const content = Array.from({ length: blocks }, (_, i) => String(i).padStart(4, "0").padEnd(1600, "x")).join("")
    const doc = await prisma.libraryDocument.create({
      data: { projectId, userId, sourceKey: randomUUID(), title: "Paper", content },
    })
    task = { id: doc.id, userId, ingestGeneration: doc.ingestGeneration }
    return doc
  }

  it("rotates through a delayed front page without dropping ready work behind it", async () => {
    const { Queue } = await import("bullmq")
    const queueState = new Queue("scholarkernel-document", { connection: { url: redisUrl } })
    const prefix = randomUUID()
    const docs = Array.from({ length: 207 }, (_, i) => ({
      id: prefix + "-" + String(i).padStart(3, "0"), projectId, userId,
      title: "rotation", content: "Synthetic", ingestGeneration: 1, updatedAt: new Date(0),
    }))
    await prisma.libraryDocument.createMany({ data: docs })
    try {
      await queue.reconcileDocuments(redisUrl, userId)
      expect(await queueState.getJob(docs[199].id + "-g1")).toBeDefined()
      expect(await queueState.getJob(docs[206].id + "-g1")).toBeUndefined()
      await queue.reconcileDocuments(redisUrl, userId)
      expect(await queueState.getJob(docs[206].id + "-g1")).toBeDefined()
    } finally {
      await Promise.all(docs.map(doc => queueState.remove(doc.id + "-g1")))
      await queueState.close()
    }
  }, 15_000)

  it("keeps restricted project inputs in a matching local vector space despite globally configured providers", async () => {
    const { id } = await create(1)
    await prisma.organization.update({ where: { id: userId }, data: { allowedProviders: ["ollama"] } })
    const { ingestDocument } = await import("@/lib/document/ingest")
    expect(await ingestDocument(task)).toBe("ready")
    const published = await prisma.libraryDocument.findUniqueOrThrow({ where: { id } })
    expect(published.embeddingVersion).toBe(embeddingVersion(true))
    expect(published.embeddingVersion).not.toBe(embeddingVersion())
    const { hybridSearch } = await import("@/lib/retrieval/hybrid-search")
    expect((await hybridSearch({ projectId, userId, query: "paper" }))[0].documentId).toBe(id)
    expect(calls).toHaveLength(0)
  })

  it("retries only the failed and outstanding batches and publishes all passages together", async () => {
    const { id } = await create(64)
    const release = Promise.withResolvers<void>()
    provider = async n => {
      if (calls.length !== 2) return response(n)
      await release.promise
      return new Response("sensitive upstream details", { status: 503 })
    }
    worker = queue.startDocumentWorker(redisUrl)
    try {
      await Promise.all([queue.enqueueDocuments([task]), queue.enqueueDocuments([task])])
      await vi.waitFor(() => expect(calls).toHaveLength(2), { timeout: 7000 })
      expect(await prisma.documentIngestCheckpoint.count({ where: { documentId: id } })).toBe(32)
      expect(await prisma.documentChunk.count({ where: { documentId: id } })).toBe(0)
      expect(await store.claimDocument(task)).toBeNull()
      expect(await store.failDocument(task, "lease_expired")).toBe("stale")
      expect(await store.renewDocument(task)).toBe(true)
    } finally {
      release.resolve()
    }
    await vi.waitFor(async () => {
      expect(await prisma.libraryDocument.findUnique({ where: { id } })).toMatchObject({
        status: "ready", ingestGeneration: 1, ingestFailures: 1, ingestError: null,
        ingestLeaseUntil: null, embeddingVersion: embeddingVersion(),
      })
    }, { timeout: 8000 })
    expect(calls.map(c => c.length)).toEqual([32, 32, 32, 1])
    expect(calls[2]).toEqual(calls[1])
    expect(await prisma.documentChunk.count({ where: { documentId: id } })).toBe(65)
    expect(await prisma.documentIngestCheckpoint.count({ where: { documentId: id } })).toBe(0)
  }, 20_000)

  it("takes over a killed BullMQ worker without accepting writes from the previous generation", async () => {
    const doc = await create(32)
    const { id } = doc
    // Real queue, real worker, real DB. The remote provider is stubbed inside
    // the subprocess; kill it while the second embedding call is in flight.
    const child = spawn(process.execPath, ["--import", "tsx", "-e", `
      const { startDocumentWorker } = require("./src/lib/document/worker.ts")
      let calls = 0
      globalThis.fetch = async (_, init) => {
        const { input } = JSON.parse(init.body)
        if (++calls === 2) {
          process.send("second")
          return new Promise(() => {})
        }
        return Response.json({ data: input.map((_, index) => ({ index, embedding: Array(1536).fill(1) })) })
      }
      startDocumentWorker(process.env.REDIS_URL)
    `], { stdio: ["ignore", "ignore", "inherit", "ipc"] })
    try {
      const signal = once(child, "message", { signal: AbortSignal.timeout(12_000) })
      await queue.enqueueDocuments([task])
      expect((await signal)[0]).toBe("second")
    } finally {
      if (child.exitCode === null && child.signalCode === null) {
        const exited = once(child, "exit")
        child.kill("SIGKILL")
        await exited
      }
    }
    expect(await prisma.documentIngestCheckpoint.count({ where: { documentId: id } })).toBe(32)
    // Accelerate the lease deadline without waiting for the stranded BullMQ lock.
    await prisma.libraryDocument.update({ where: { id }, data: { ingestLeaseUntil: new Date(0) } })
    expect(await store.renewDocument(task)).toBe(false)
    await Promise.all([queue.reconcileDocuments(redisUrl, userId), queue.reconcileDocuments(redisUrl, userId)])
    expect(await store.claimDocument(task)).toBeNull()
    const release = Promise.withResolvers<void>()
    provider = async n => { await release.promise; return response(n) }
    worker = queue.startDocumentWorker(redisUrl)
    try {
      await vi.waitFor(() => expect(calls).toHaveLength(1), { timeout: 5000 })
      expect(calls[0]).toHaveLength(1)
      expect(await store.failDocument(task, "invalid_source")).toBe("stale")
      expect(await store.checkpointBatch(task, "old", ["old"], [vector])).toBe(false)
      const { extractLibraryDocument } = await import("@/lib/document/library-layout")
      expect(await store.publishDocument(task, "old", [], await extractLibraryDocument(doc))).toBe(false)
      expect(await prisma.libraryDocument.findUnique({ where: { id } })).toMatchObject({
        status: "processing", ingestGeneration: 1, ingestFailures: 1,
      })
    } finally {
      release.resolve()
    }
    await vi.waitFor(async () => {
      expect(await prisma.libraryDocument.findUnique({ where: { id } })).toMatchObject({ status: "ready", ingestGeneration: 1 })
    }, { timeout: 5000 })
    expect(await prisma.documentChunk.count({ where: { documentId: id } })).toBe(33)
    expect(calls).toHaveLength(1)
  }, 28_000)

  it("bounds retries, hides provider details and reuses unchanged inputs after a manual retry", async () => {
    const { id, content } = await create(32)
    const { ingestDocument } = await import("@/lib/document/ingest")
    provider = async n => calls.length === 1 ? response(n) : new Response("private upstream error", { status: 503 })
    for (let generation = 0; generation < 3; generation++) {
      await prisma.libraryDocument.update({ where: { id }, data: { ingestRetryAt: null } })
      await ingestDocument({ ...task, ingestGeneration: generation })
    }
    expect(await prisma.libraryDocument.findUnique({ where: { id } })).toMatchObject({
      status: "failed", ingestError: "embedding_failed", ingestFailures: 3, ingestLeaseUntil: null,
    })
    expect(calls.map(c => c.length)).toEqual([32, 1, 1, 1])
    expect(await prisma.documentIngestCheckpoint.count({ where: { documentId: id } })).toBe(32)
    // A corrected source changes one previously successful input, not the other 31.
    await prisma.libraryDocument.update({ where: { id }, data: { content: "A" + content!.slice(1) } })
    provider = async n => response(n)
    const { POST } = await import("@/app/api/documents/ingest/route")
    const retry = () => POST(new Request("https://app.test/ingest", { method: "POST", body: JSON.stringify({ id }) }))
    // The caller must be a real member; create a separate personal organization.
    const other = randomUUID()
    session.mockReset().mockResolvedValueOnce(other).mockResolvedValue(userId)
    await prisma.user.create({ data: { id: other } })
    try { expect((await retry()).status).toBe(404) }
    finally { await prisma.user.delete({ where: { id: other } }) }
    await Promise.all([retry(), retry()])
    worker = queue.startDocumentWorker(redisUrl)
    await vi.waitFor(async () => {
      expect(await prisma.libraryDocument.findUnique({ where: { id } })).toMatchObject({
        status: "ready", ingestFailures: 0, ingestError: null, ingestGeneration: 4,
      })
    }, { timeout: 5000 })
    expect(calls.map(c => c.length)).toEqual([32, 1, 1, 1, 2])
  }, 15_000)

  it("invalidates old model versions, rolls back incomplete publication and cascades staged data", async () => {
    const doc = await create(1)
    const { id } = doc
    const { extractLibraryDocument } = await import("@/lib/document/library-layout")
    const { inputHash } = await import("@/lib/document/ingest")
    const extracted = await extractLibraryDocument(doc)
    const hashes = extracted.chunks.map(c => inputHash(c.text))
    await store.claimDocument(task)
    const old = embeddingVersion()
    await store.checkpointBatch(task, old, hashes, hashes.map(() => vector))
    vi.stubEnv("EMBEDDING_MODEL_VERSION", "revision-B")
    const version = embeddingVersion()
    expect(version).not.toBe(old)
    expect(await store.reusableHashes(task, version, hashes)).toEqual(new Set())
    await store.checkpointBatch(task, version, hashes.slice(0, 1), [vector])
    await prisma.documentChunk.create({ data: { documentId: id, ordinal: 0, text: "prior committed passage" } })
    await expect(store.publishDocument(task, version, hashes, extracted)).rejects.toThrow("IncompleteCheckpoint")
    expect(await prisma.documentChunk.findMany({ where: { documentId: id }, select: { text: true } }))
      .toEqual([{ text: "prior committed passage" }])
    expect(await prisma.libraryDocument.findUnique({ where: { id } })).toMatchObject({ status: "processing" })
    expect(await prisma.documentIngestCheckpoint.count({ where: { documentId: id } })).toBe(1)
    await prisma.libraryDocument.delete({ where: { id } })
    expect(await prisma.documentIngestCheckpoint.count({ where: { documentId: id } })).toBe(0)
  })
})
