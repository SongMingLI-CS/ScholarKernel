import { randomUUID } from "node:crypto"
import { expect, it, vi } from "vitest"
import { projectLookupLimit } from "../retrieval/project-context"
import { embeddingVersion } from "../retrieval/embedding-version"
import { hybridSearch, localEmbedding, searchTerms } from "../retrieval/hybrid-search"

it.runIf(process.env.SCHOLAR_TEST_JOB_DB === "1" && process.env.SCHOLAR_TEST_RLS !== "1")(
  "accepts only matching vector versions and preserves lexical recall, ownership and rank on a provider failure",
  async () => {
    const { prisma } = await import("@/lib/prisma")
    const userId = randomUUID()
    const other = randomUUID()
    vi.stubEnv("EMBEDDING_API_URL", "")
    vi.stubEnv("RERANK_API_URL", "")
    vi.stubEnv("COHERE_API_KEY", "")
    const transport = vi.fn(async () => new Response(null, { status: 503 }))
    vi.stubGlobal("fetch", transport)
    const users = [userId, other]
    await prisma.user.createMany({ data: users.map(id => ({ id })) })
    const project = await prisma.project.create({ data: { userId, name: "Versioned corpus" } })
    const query = "检索 retrieval"
    const input = { projectId: project.id, userId, query }
    try {
      const papers = [
        { title: "Lexical", version: null, text: "检索 retrieval" },
        { title: "Stale lexical", version: "other-model", text: "检索" },
        { title: "Legacy unrelated", version: null, text: "unrelated" },
        { title: "Other embedding space", version: "other-model", text: "unrelated" },
        { title: "Current vector", version: embeddingVersion(), text: "unrelated" },
      ]
      for (const { title, version, text } of papers) {
        const doc = await prisma.libraryDocument.create({ data: {
          userId, projectId: project.id, organizationId: userId, title, status: "ready", embeddingVersion: version,
        } })
        const vector = JSON.stringify(localEmbedding(query))
        await prisma.$executeRaw`
          INSERT INTO "DocumentChunk" (id, "documentId", ordinal, text, embedding, tsv)
          VALUES (${randomUUID()}, ${doc.id}, 0, ${text}, ${vector}::vector, to_tsvector('simple', ${searchTerms(text).join(" ")}))
        `
      }
      const ranked = await hybridSearch(input)
      expect(ranked.map(hit => hit.title)).toEqual(["Lexical", "Stale lexical", "Current vector"])
      vi.stubEnv("EMBEDDING_API_URL", "https://vector.invalid")
      expect(await hybridSearch({ ...input, userId: other })).toEqual([])
      expect(transport).not.toHaveBeenCalled()
      const staleOnly = await hybridSearch(input)
      expect(transport).not.toHaveBeenCalled()
      await prisma.libraryDocument.updateMany({
        where: { projectId: project.id, title: "Current vector" }, data: { embeddingVersion: embeddingVersion() },
      })
      const lexical = await hybridSearch(input)
      expect(transport).toHaveBeenCalledOnce()
      expect(lexical).toEqual(staleOnly)
      expect(lexical.map(hit => [hit.title, hit.source_id])).toEqual([["Lexical", "1"], ["Stale lexical", "2"]])
      // The bounded agent path must keep the two known, bilingual top hits.
      // Compare to the original 60-paper budget on a corpus larger than both budgets.
      vi.stubEnv("EMBEDDING_API_URL", "")
      const bench = await prisma.project.create({ data: { userId, name: "Budget corpus" } })
      try {
        const targets = ["机器翻译", "graph retrieval"]
        const fixtures = Array.from({ length: 70 }, (_, i) => ({
          id: randomUUID(), title: "Fixture " + i, text: targets[i] ?? ("Control sample " + i),
        }))
        await prisma.libraryDocument.createMany({ data: fixtures.map(({ id, title }) => ({
          id, title, userId, projectId: bench.id, organizationId: userId, status: "ready", embeddingVersion: embeddingVersion(),
        })) })
        const batch = fixtures.map(f => ({
          ...f, terms: searchTerms(f.text).join(" "), embedding: localEmbedding(f.text),
        }))
        await prisma.$executeRaw`
          INSERT INTO "DocumentChunk" (id, "documentId", ordinal, text, embedding, tsv)
          SELECT id, id, 0, text, embedding::text::vector, to_tsvector('simple', terms)
          FROM jsonb_to_recordset(${JSON.stringify(batch)}::jsonb)
            AS c(id text, text text, terms text, embedding jsonb)
        `
        for (const [i, text] of targets.entries()) {
          const args = { userId, query: text, projectId: bench.id }
          const baseline = await hybridSearch({ ...args, limit: 60 })
          expect(baseline).toHaveLength(60)
          expect(baseline[0].title).toBe(fixtures[i].title)
          for (const limit of [projectLookupLimit(text), projectLookupLimit("比较 " + text)]) {
            const bounded = await hybridSearch({ ...args, limit })
            expect(bounded).toHaveLength(limit)
            expect(bounded[0]).toEqual(baseline[0])
          }
        }
        expect(transport).toHaveBeenCalledOnce()
      } finally {
        await prisma.project.delete({ where: { id: bench.id } })
      }
    } finally {
      await prisma.project.delete({ where: { id: project.id } })
      await prisma.user.deleteMany({ where: { id: { in: users } } })
      vi.unstubAllEnvs()
      vi.unstubAllGlobals()
    }
  }, 15_000)
