import { readFile } from "node:fs/promises"
import { basename, extname, resolve } from "node:path"

import { Bm25Index, formatBm25Excerpt } from "@/lib/document/bm25"
import { parseLayoutAwareDocument } from "@/lib/document/layout-aware-parser"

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
  const parsed = await parseLayoutAwareDocument({
    buffer,
    filename,
    mimeType: "application/pdf",
  })

  if (parsed.chunks.length === 0) {
    console.error(
      "PDF_TEXT_EXTRACTION_EMPTY: no searchable text was extracted. The PDF may be image-only or use unsupported font encoding; configure a real LAYOUT_PARSER_URL or provide a text-based PDF."
    )
    process.exitCode = 3
    return
  }

  const results = new Bm25Index(parsed.chunks).search(query, 5)
  console.log(
    JSON.stringify(
      {
        mode: "local-bm25-retrieval",
        outputType: "ranked-source-excerpts",
        modelGenerated: false,
        sourceFile: filename,
        parser: parsed.parser,
        indexedChunks: parsed.chunks.length,
        retrievalLimitations:
          parsed.chunks.length < 2 ? ["Fewer than two chunks were extracted; this run does not measure ranking quality."] : [],
        query,
        warnings: parsed.warnings,
        results: results.map(({ chunk, score }, index) => ({
          rank: index + 1,
          score: Number(score.toFixed(4)),
          source: filename,
          page: chunk.metadata.page ?? null,
          section: chunk.metadata.section,
          excerpt: formatBm25Excerpt(chunk.text, query),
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
