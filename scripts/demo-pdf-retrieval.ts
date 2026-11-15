import { readFile } from "node:fs/promises"
import { basename, extname, resolve } from "node:path"

import { Bm25Index, formatBm25Excerpt } from "@/lib/document/bm25"
import { parseLayoutAwareDocument } from "@/lib/document/layout-aware-parser"
import { configuredLocalEmbeddingProvider, cosineSimilarity } from "@/lib/document/embedding-gateway"
import { rerankWithLocalService } from "@/lib/document/rerank-gateway"
import { fuseAcademicSearchHits } from "@/lib/tools/academic-search-strategy"
import type { AcademicSearchHit } from "@/lib/tools/search-tool"

function printUsage() {
  console.error("Usage: npm run demo:pdf -- <paper.pdf> <query>")
  console.error("Runs local PDF parsing and BM25 retrieval; no model response is generated.")
}

async function main() {
  const [inputPath, ...queryParts] = process.argv.slice(2)
  const query = queryParts.join(" ").trim()
  if (!inputPath || !query || extname(inputPath).toLowerCase() !== ".pdf") {
    printUsage()
    process.exitCode = 2
    return
  }

  const absolutePath = resolve(inputPath)
  const filename = basename(absolutePath)
  const buffer = await readFile(absolutePath)
  const parseStartedAt = performance.now()
  const parsed = await parseLayoutAwareDocument({
    buffer,
    filename,
    mimeType: "application/pdf",
  })
  const parseMs = performance.now() - parseStartedAt

  if (parsed.chunks.length === 0) {
    console.error(
      "PDF_TEXT_EXTRACTION_EMPTY: no searchable text was extracted. The PDF may be image-only or use unsupported font encoding; configure a real LAYOUT_PARSER_URL or provide a text-based PDF."
    )
    process.exitCode = 3
    return
  }

  const lexicalResults = new Bm25Index(parsed.chunks).search(query, 28)
  const lexical = lexicalResults.map(({ chunk, score }, index): AcademicSearchHit => ({
    source_id: String(index + 1),
    title: `${filename} · ${chunk.metadata.section}`,
    url: `scholarkernel://demo/${encodeURIComponent(filename)}/chunks/${chunk.metadata.index}`,
    snippet: chunk.text,
    source: "local PDF",
    sourceKind: "local_document",
    chunkId: String(chunk.metadata.index),
    section: chunk.metadata.section,
    ...(chunk.metadata.page ? { pageNumber: chunk.metadata.page } : {}),
    retrievalScore: score,
    retrieverModel: "bm25-char-bigram-v1",
  }))
  const warnings = [...parsed.warnings]
  let dense: AcademicSearchHit[] = []
  let embeddingModel: string | undefined
  let embeddingRevision: string | undefined
  try {
    const embeddingProvider = configuredLocalEmbeddingProvider()
    if (!embeddingProvider) {
      warnings.push("LOCAL_EMBEDDING_API_URL and LOCAL_EMBEDDING_REVISION are unset; dense retrieval was not run.")
    } else {
      const [queryEmbedding, passageEmbeddings] = await Promise.all([
        embeddingProvider.embedBatch([query], "query"),
        embeddingProvider.embedBatch(parsed.chunks.map((chunk) => chunk.text), "passage"),
      ])
      embeddingModel = queryEmbedding.model
      embeddingRevision = queryEmbedding.revision
      dense = parsed.chunks.map((chunk, index): AcademicSearchHit => ({
        source_id: String(index + 1),
        title: `${filename} · ${chunk.metadata.section}`,
        url: `scholarkernel://demo/${encodeURIComponent(filename)}/chunks/${chunk.metadata.index}`,
        snippet: chunk.text,
        source: "local PDF",
        sourceKind: "local_document",
        chunkId: String(chunk.metadata.index),
        section: chunk.metadata.section,
        ...(chunk.metadata.page ? { pageNumber: chunk.metadata.page } : {}),
        denseScore: cosineSimilarity(queryEmbedding.vectors[0]!, passageEmbeddings.vectors[index]!),
        retrieverModel: `${embeddingProvider.model}@${embeddingProvider.revision}`,
      })).sort((a, b) => (b.denseScore ?? -Infinity) - (a.denseScore ?? -Infinity)).slice(0, 28)
    }
  } catch (error) {
    warnings.push(`Dense retrieval unavailable: ${error instanceof Error ? error.message : String(error)}`)
  }
  const fused = fuseAcademicSearchHits(dense.length ? [lexical, dense] : [lexical], 10)
  let results = fused
  let rerankerModel: string | undefined
  try {
    const reranked = await rerankWithLocalService(query, fused.map((hit) => `${hit.title}\n${hit.snippet ?? ""}`))
    if (reranked) {
      rerankerModel = `${reranked.model}@${reranked.revision}`
      results = [...reranked.scores]
        .sort((a, b) => b.score - a.score || a.index - b.index)
        .slice(0, 5)
        .map((row, index) => ({ ...fused[row.index]!, source_id: String(index + 1), rerankScore: row.score }))
    } else {
      warnings.push("LOCAL_RERANK_API_URL or LOCAL_RERANK_REVISION is unset; CrossEncoder reranking was not run.")
    }
  } catch (error) {
    warnings.push(`CrossEncoder reranking unavailable: ${error instanceof Error ? error.message : String(error)}`)
  }
  if (results.length > 5) results = results.slice(0, 5)
  const chunkLengths = parsed.chunks.map((chunk) => chunk.text.length).sort((a, b) => a - b)
  const medianChunkLength = chunkLengths.length
    ? chunkLengths[Math.floor((chunkLengths.length - 1) / 2)]!
    : 0
  const p95ChunkLength = chunkLengths.length
    ? chunkLengths[Math.ceil(chunkLengths.length * 0.95) - 1]!
    : 0
  const sourcePagesRepresented = [...new Set(parsed.chunks
    .map((chunk) => chunk.metadata.page)
    .filter((page): page is number => page !== undefined))].sort((a, b) => a - b)
  console.log(
    JSON.stringify(
      {
        mode: "local-hybrid-retrieval",
        outputType: "ranked-source-excerpts",
        modelGenerated: false,
        sourceFile: filename,
        parser: parsed.parser,
        pdfBytes: buffer.length,
        parseMs: Number(parseMs.toFixed(2)),
        extractedCharacters: parsed.text.length,
        indexedChunks: parsed.chunks.length,
        indexStorage: "ephemeral-demo-index",
        retrievalStages: {
          bm25: lexical.length > 0,
          dense: dense.length > 0,
          rrf: lexical.length > 0 && dense.length > 0,
          crossEncoder: Boolean(rerankerModel),
          embeddingModel,
          embeddingRevision,
          rerankerModel,
        },
        emptyChunks: parsed.chunks.filter((chunk) => !chunk.text.trim()).length,
        sourcePagesRepresented,
        chunkCharacters: {
          min: chunkLengths[0] ?? 0,
          median: medianChunkLength,
          p95: p95ChunkLength,
          max: chunkLengths.at(-1) ?? 0,
        },
        retrievalLimitations:
          parsed.chunks.length < 2 ? ["Fewer than two chunks were extracted; this run does not measure ranking quality."] : [],
        query,
        warnings,
        results: results.map((hit, index) => ({
          rank: index + 1,
          scores: {
            bm25: typeof hit.retrievalScore === "number" ? Number(hit.retrievalScore.toFixed(4)) : null,
            dense: typeof hit.denseScore === "number" ? Number(hit.denseScore.toFixed(4)) : null,
            rrf: typeof hit.rrfScore === "number" ? Number(hit.rrfScore.toFixed(6)) : null,
            crossEncoder: typeof hit.rerankScore === "number" ? Number(hit.rerankScore.toFixed(4)) : null,
          },
          source: filename,
          page: hit.pageNumber ?? null,
          section: hit.section,
          excerpt: formatBm25Excerpt(hit.snippet ?? "", query),
        })),
      },
      null,
      2
    )
  )
}

main().catch((error: unknown) => {
  const message = error instanceof Error ? error.message : String(error)
  console.error(`PDF_DEMO_FAILED: ${message}`)
  process.exitCode = 1
})
