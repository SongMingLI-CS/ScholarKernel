import { readFileSync } from "node:fs"
import { inspectImages, releasePlan, transition, verifyDrill } from "./release-core.mjs"

const input = file => JSON.parse(readFileSync(file, "utf8"))
try {
  const plan = releasePlan()
  const [mode, path, ...extra] = process.argv.slice(2)
  let result = plan
  if (extra.length) throw new Error()
  if (mode === "--previous" && path) result = { ...plan, transition: transition(plan, input(path)) }
  else if (mode === "--verify-report" && path) {
    verifyDrill(plan, input(path))
    result = { ...plan, rehearsal: "verified" }
  } else if (mode === "--inspect-images" && !path) {
    result = inspectImages(plan, input(0))
  } else if (mode) throw new Error()
  console.log(JSON.stringify(result))
} catch {
  console.error("Release check failed. Verify clean Git inputs, lockfile, image pins, migration history and evidence freshness.")
  process.exitCode = 1
}
