import { createHash } from "node:crypto"
import { readFileSync } from "node:fs"
import { join } from "node:path"
import { pdfPassages } from "@/lib/document/library-layout"
import { comparisonFields, extractComparison } from "@/lib/retrieval/comparison"

// Manually selected PDF.js passage indices, NOT ranked results or an estimate
// of recall. Each field must come from a literal span on the annotated PDF page.
const sources = [
  {
    id: "2020.ccl-1.21", sha256: "46871436514c3e2f7ea777f98337e79506d21e56aec6acee75de3faba97c87b5",
    chunks: [1, 63, 75],
    targets: {
      method: { page: 1, anchors: ["联合依存分析的语义组合模型"] },
      dataset: { page: 7, anchors: ["CTB5", "LCQMC"] },
      metric: { page: 1, anchors: ["F1", "78.03%"] },
      limitation: { page: 9, anchors: ["明显的差距"] },
    },
  },
  {
    id: "2020.emnlp-main.550", sha256: "2abfc7991519be2b8ce30215905516fdb593218b7bf59e50ece0d8a088a7c4d5",
    chunks: [10, 27, 40],
    targets: {
      method: { page: 2, anchors: ["dual-encoder architecture"] },
      dataset: { page: 4, anchors: ["five QA datasets"] },
      metric: { page: 5, anchors: ["78.4%", "59.1%", "Natural Questions"] },
      limitation: { page: 5, anchors: ["exception of SQuAD"] },
    },
  },
]

async function main(dir: string) {
  if (!dir) throw new Error("Pass the local PDF directory. See evals/README.md.")
  for (const source of sources) {
    const pdf = readFileSync(join(dir, source.id + ".pdf"))
    if (createHash("sha256").update(pdf).digest("hex") !== source.sha256) {
      throw new Error("Unexpected digest: " + source.id)
    }
    const passages = await pdfPassages(pdf)
    const fields = extractComparison(source.chunks.map(index => ({ ...passages[index], chunkId: String(index) })))
    const checks = comparisonFields.map(field => {
      const quote = fields[field]
      const target = source.targets[field]
      const original = quote && passages[Number(quote.chunkId)]
      const passed = !!(original && quote && original.page === target.page && quote.page === original.page &&
        quote.text === original.text.slice(quote.start, quote.end) &&
        target.anchors.every(s => quote.text.replace(/\s+/g, "").includes(s.replace(/\s+/g, ""))))
      return { field, page: quote?.page, passed }
    })
    console.log({ paper: source.id, passages: passages.length, checks })
    if (checks.some(c => !c.passed)) process.exitCode = 1
  }
}
main(process.argv[2]).catch(error => { console.error(error); process.exitCode = 1 })
