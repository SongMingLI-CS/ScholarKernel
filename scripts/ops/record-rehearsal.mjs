import { readFileSync, writeFileSync } from "node:fs"
import { isAbsolute } from "node:path"
import { DRILL_CHECKS, releasePlan, verifyDrill } from "./release-core.mjs"

// Called only at the end of the isolated Docker drill, after successful teardown.
// A local file is not a signature; promotion also requires trusted CI provenance.
try {
  const [planPath, imagesPath, output] = process.argv.slice(2)
  const plan = releasePlan()
  const before = JSON.parse(readFileSync(planPath, "utf8"))
  if (before.releaseId !== plan.releaseId || before.revision !== plan.revision) throw new Error()
  const images = JSON.parse(readFileSync(imagesPath, "utf8"))
  const report = {
    schema: "scholarkernel.rehearsal/v1", status: "passed", revision: plan.revision,
    releaseId: plan.releaseId, completedAt: new Date().toISOString(),
    checks: Object.fromEntries(DRILL_CHECKS.map(key => [key, true])),
    images: { web: images.web, worker: images.worker, migrate: images.migrate },
  }
  verifyDrill(plan, report)
  if (output) {
    if (!isAbsolute(output)) throw new Error()
    writeFileSync(output, JSON.stringify(report) + "\n", { flag: "wx", mode: 0o600 })
  }
  console.log(JSON.stringify(report))
} catch {
  console.error("Cannot finalize rehearsal: check source revision, image IDs and the fresh absolute report path.")
  process.exitCode = 1
}
