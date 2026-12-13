import "dotenv/config"
import { checkDeployment } from "../../src/lib/ops/preflight"

const issues = checkDeployment(process.env)
if (issues.length) {
  console.error("Release preflight failed; check: " + issues.join(", "))
  process.exitCode = 1
} else {
  console.info("Release preflight passed (configuration only, no external requests).")
}
