import { afterEach, describe, expect, it, vi } from "vitest"

import { canonicalUrlKey, dedupeAcademicHits, rerankAcademicHits, rerankWithLocalService } from "@/lib/document/rerank-gateway"
import type { AcademicSearchHit } from "@/lib/tools/search-tool"

describe("rerankAcademicHits", () => {
  afterEach(() => {
    vi.unstubAllEnvs()
    vi.unstubAllGlobals()
  })

  it("keeps the custom local-document scheme distinct from HTTPS URLs", () => {
    const local = "scholarkernel://documents/d1/chunks/c1"
    const remote = "https://documents/d1/chunks/c1"

    expect(canonicalUrlKey(local)).not.toBe(canonicalUrlKey(remote))
    expect(dedupeAcademicHits([
      { source_id: "", title: "Local", url: local },
      { source_id: "", title: "Remote", url: remote },
    ])).toHaveLength(2)
  })

  it("narrows recall pool to final top-k", async () => {
    const hits: AcademicSearchHit[] = Array.from({ length: 12 }, (_, i) => ({
      source_id: String(i + 1),
      title: i === 3 ? "Transformer attention for NLP" : `Paper ${i}`,
      url: `https://ex.test/${i}`,
      snippet: i === 3 ? "Self-attention mechanism in transformers" : "Unrelated topic",
    }))

    const out = await rerankAcademicHits("transformer attention NLP", hits, {
      recallLimit: 12,
      finalTopK: 5,
    })

    expect(out.recallCount).toBe(12)
    expect(out.hits).toHaveLength(5)
    expect(out.hits[0]?.title).toContain("Transformer")
    expect(out.hits[0]?.source_id).toBe("1")
  })

  it("uses the configured loopback CrossEncoder and validates its pinned identity", async () => {
    vi.stubEnv("LOCAL_RERANK_API_URL", "http://127.0.0.1:8787/rerank")
    vi.stubEnv("LOCAL_RERANK_MODEL", "cross-encoder/mmarco-mMiniLMv2-L12-H384-v1")
    vi.stubEnv("LOCAL_RERANK_REVISION", "8008f0154ca2387468013ed439df09d70c122412")
    vi.stubGlobal("fetch", vi.fn(async (_input: RequestInfo | URL, init?: RequestInit) => {
      expect(JSON.parse(String(init?.body))).toMatchObject({ query: "attention", documents: ["candidate"] })
      return Response.json({
        model: "cross-encoder/mmarco-mMiniLMv2-L12-H384-v1",
        revision: "8008f0154ca2387468013ed439df09d70c122412",
        scores: [{ index: 0, score: 0.93 }],
      })
    }))

    await expect(rerankWithLocalService("attention", ["candidate"])).resolves.toMatchObject({
      model: "cross-encoder/mmarco-mMiniLMv2-L12-H384-v1",
      scores: [{ index: 0, score: 0.93 }],
    })
  })
})
