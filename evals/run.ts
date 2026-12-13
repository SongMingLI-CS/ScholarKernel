import { mkdirSync, writeFileSync } from "node:fs"
import golden from "./golden.json"
import { parseAndValidateTaskList, buildPeerReviewWorkflowNodes } from "@/lib/agent/planner"
import { hasPeerReviewScoreGap } from "@/lib/agent/peer-review-score-gap"
import { applyColumnReorder } from "@/lib/document/column-reorder"
import { normalizeAcademicFormulas } from "@/lib/document/formula-normalizer"
import { extractPdfLayoutBlocks } from "@/lib/document/pdf-text-extract"
import { verifyCitations } from "@/lib/tools/citation-verifier"

const elapsed: number[] = []
function rate<T>(items: T[], check: (item: T) => boolean) {
  let passed = 0
  for (const item of items) {
    const start = performance.now()
    try { if (check(item)) passed++ } catch { console.error("Evaluation case failed", passed) }
    elapsed.push(performance.now() - start)
  }
  return passed / items.length
}
const citations = rate(golden.citations, item => {
  const result = verifyCitations(item.text, golden.papers)
  return result.checked > 0 && JSON.stringify(result.unsupported) === JSON.stringify(item.unsupported)
})
const planner = rate(golden.plans, item => parseAndValidateTaskList(item.text)[0]?.type === item.expected)
const peerReview = rate(golden.reviews, item => {
  const plan = buildPeerReviewWorkflowNodes()
  return plan.filter(node => node.type === "peer_review").length >= 3 && hasPeerReviewScoreGap(item.r1, item.r2) === item.disagree
})
const layout = rate([golden.columns], rows => {
  const stream = rows.flatMap((r, i) => r.map((s, j) =>
    "BT /F1 12 Tf 1 0 0 1 " + (40 + j * 300) + " " + (700 - i * 25) + " Tm (" + s + ") Tj ET")).join("\n")
  const pdf = Buffer.from("%PDF-1.7\n1 0 obj\n<< /Length " + stream.length + " >>\nstream\n" + stream + "\nendstream\nendobj\n%%EOF")
  const parsed = extractPdfLayoutBlocks(pdf)
  const out = applyColumnReorder(parsed.text, parsed.blocks)
  return out.layout === "double" && out.text.indexOf("Discussion") < out.text.indexOf("Methods") &&
    normalizeAcademicFormulas(out.text).includes("$$E = mc^2$$")
})
elapsed.sort((a, b) => a - b)
const report = {
  suite: "Offline academic fixtures", cases: elapsed.length, citationVerification: citations, planner, peerReview, layout,
  p95Ms: elapsed[Math.ceil(elapsed.length * 0.95) - 1],
  passed: citations >= 0.98 && planner >= 0.99 && peerReview >= 0.98 && layout === 1,
}
mkdirSync("evals/reports", { recursive: true })
writeFileSync("evals/reports/quality.json", JSON.stringify(report, null, 2))
writeFileSync("evals/reports/quality.md", "# Academic regression results\n\n" +
  Object.entries(report).map(([k, v]) => "- **" + k + "** " + v).join("\n") + "\n")
console.log(report)
if (!report.passed) process.exitCode = 1
