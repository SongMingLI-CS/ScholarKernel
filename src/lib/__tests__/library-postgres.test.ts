import { randomUUID } from "node:crypto"
import { expect, it, vi } from "vitest"
// Keep consumers of the same disposable BullMQ queue in one Vitest process.
import "./document-ingest-cases"

it.runIf(process.env.SCHOLAR_TEST_JOB_DB === "1" && process.env.SCHOLAR_TEST_REDIS_URL)(
  "runs a real 55-paper import through BullMQ and scopes hybrid retrieval and previews by owner", async () => {
    const redisUrl = process.env.SCHOLAR_TEST_REDIS_URL!
    vi.stubEnv("REDIS_URL", redisUrl)
    const { prisma } = await import("@/lib/prisma")
    const { startDocumentWorker, closeDocumentQueue, enqueueDocuments } = await import("@/lib/document/worker")
    const { hybridSearch } = await import("@/lib/retrieval/hybrid-search")
    const users = [randomUUID(), randomUUID()]
    const userId = users[0]
    await prisma.user.createMany({ data: users.map(id => ({ id })) })
    const project = await prisma.project.create({ data: { userId, name: "Corpus" } })
    const worker = startDocumentWorker(redisUrl)
    try {
      const docs = await prisma.libraryDocument.createManyAndReturn({ data: Array.from({ length: 55 }, (_, i) => ({
        title: "Article " + i, projectId: project.id, userId, organizationId: userId,
        content: i === 39 ? "Transformer retrieval benchmark 机器学习" : "Attention study " + i,
      })) })
      await enqueueDocuments(docs)
      await vi.waitFor(async () => {
        expect(await prisma.libraryDocument.count({ where: { projectId: project.id, status: "ready" } })).toBe(55)
      }, { timeout: 25_000, interval: 200 })
      const args = { userId, projectId: project.id, query: "Transformer 机器学习", limit: 55 }
      const hits = await hybridSearch(args)
      expect(hits).toHaveLength(55)
      expect(hits[0].title).toBe("Article 39")
      expect(hits[0].url).toContain("/preview?chunkId=")
      expect(await hybridSearch({ ...args, userId: users[1] })).toEqual([])
      await enqueueDocuments(docs)
      expect(await prisma.documentChunk.count({ where: { document: { projectId: project.id } } })).toBe(55)
    } finally {
      await worker.close()
      await closeDocumentQueue()
      await prisma.project.delete({ where: { id: project.id } })
      await prisma.user.deleteMany({ where: { id: { in: users } } })
      vi.unstubAllEnvs()
    }
  }, 35_000)
