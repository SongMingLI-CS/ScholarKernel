import { mkdirSync, writeFileSync } from "node:fs"
import { evaluateRetrieval } from "./retrieval-metrics"

evaluateRetrieval().then(report => {
  mkdirSync("evals/reports", { recursive: true })
  writeFileSync("evals/reports/retrieval-quality.json", JSON.stringify(report, null, 2) + "\n")
  console.log(report)
  if (!report.passed) process.exitCode = 1
}).catch(error => { console.error(error); process.exitCode = 1 })
