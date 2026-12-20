import { mkdirSync, writeFileSync } from "node:fs"
import golden from "./golden.json"
import { parseAndValidateTaskList, buildPeerReviewWorkflowNodes } from "@/lib/agent/planner"
import { hasPeerReviewScoreGap } from "@/lib/agent/peer-review-score-gap"
import { applyColumnReorder } from "@/lib/document/column-reorder"
import { normalizeAcademicFormulas } from "@/lib/document/formula-normalizer"
import { extractPdfLayoutBlocks } from "@/lib/document/pdf-text-extract"
import { verifyCitations } from "@/lib/tools/citation-verifier"
import { nearestP95 } from "./quality"

const elapsed: number[] = []
const failures: string[] = []
function rate<T>(name: string, items: T[], check: (item: T) => boolean) {
  let passed = 0
  for (const [index, item] of items.entries()) {
    const start = performance.now()
    let ok = false
    try { ok = check(item) } catch { /* record only the fixture ID, not input or exception contents */ }
    if (ok) passed++
    else failures.push(name + ":" + (index + 1))
    elapsed.push(performance.now() - start)
  }
  return { passed, total: items.length, rate: items.length ? passed / items.length : null }
}
const citations = rate("citations", golden.citations, item => {
  const result = verifyCitations(item.text, golden.papers)
  return result.bodyChecked === item.bodyChecked && result.appendixChecked === item.appendixChecked &&
    JSON.stringify(result.unmatched) === JSON.stringify(item.unmatched) &&
    JSON.stringify(result.unsupported) === JSON.stringify(item.unsupported)
})
const planner = rate("planner", golden.plans, item => parseAndValidateTaskList(item.text)[0]?.type === item.expected)
const peerReview = rate("peerReview", golden.reviews, item => {
  const plan = buildPeerReviewWorkflowNodes()
  return plan.filter(node => node.type === "peer_review").length >= 3 && hasPeerReviewScoreGap(item.r1, item.r2) === item.disagree
})
const layout = rate("layout", [golden.columns], rows => {
  const stream = rows.flatMap((r, i) => r.map((s, j) =>
    "BT /F1 12 Tf 1 0 0 1 " + (40 + j * 300) + " " + (700 - i * 25) + " Tm (" + s + ") Tj ET")).join("\n")
  const pdf = Buffer.from("%PDF-1.7\n1 0 obj\n<< /Length " + stream.length + " >>\nstream\n" + stream + "\nendstream\nendobj\n%%EOF")
  const parsed = extractPdfLayoutBlocks(pdf)
  const out = applyColumnReorder(parsed.text, parsed.blocks)
  return out.layout === "double" && out.text.indexOf("Discussion") < out.text.indexOf("Methods") &&
    normalizeAcademicFormulas(out.text).includes("$$E = mc^2$$")
})
const groups = { citationVerification: citations, planner, peerReview, layout }
const report = {
  suite: "Offline academic fixtures", cases: elapsed.length, groups, failures,
  fixtureP95Ms: nearestP95(elapsed), online: "not measured",
  passed: Object.values(groups).every(group => group.total > 0 && group.passed === group.total),
}
mkdirSync("evals/reports", { recursive: true })
writeFileSync("evals/reports/quality.json", JSON.stringify(report, null, 2) + "\n")
writeFileSync("evals/reports/quality.md", [
  "# Offline academic regression", "",
  "Only deterministic cases. Online model quality and latency were not measured.", "",
  "| Check | Matched expected result |", "| --- | ---: |",
  ...Object.entries(groups).map(([name, group]) => "| " + name + " | " + group.passed + "/" + group.total + " |"),
  "", "Fixture P95 (ms): " + report.fixtureP95Ms,
  "Failed fixture IDs: " + (failures.join(", ") || "none"), "Passed: " + report.passed, "",
].join("\n"))
console.log(report)
if (!report.passed) process.exitCode = 1
