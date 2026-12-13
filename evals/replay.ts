import { readFileSync } from "node:fs"
import { evaluateSamples } from "./quality"

// Opt-in replay only: no model calls, data exports, or contact with a live deployment.
function main(path: string) {
  if (!path) throw new Error("Missing path")
  const rows = readFileSync(path, "utf8").split(/\r?\n/).filter(s => s.trim()).map(s => JSON.parse(s))
  const result = evaluateSamples(rows)
  console.log(JSON.stringify(result, null, 2))
  process.exitCode = result.status === "passed" ? 0 : result.status === "insufficient" ? 2 : 1
}
try { main(process.argv[2]) } catch {
  // Neither JSON parser errors nor row contents should end up in CI logs.
  console.error("Invalid or unreadable capture. Check schema, IDs and deployment consistency in evals/README.md.")
  process.exitCode = 3
}
