import { cleanupRetention } from "../src/lib/auth/privacy"
import { closePrisma } from "../src/lib/prisma"
import { assertRuntimeRole } from "../src/lib/ops/runtime-role"

async function run() {
  const args = process.argv.slice(2)
  if (args.length > 1 || (args.length && args[0] !== "--dry-run" && args[0] !== "--apply")) {
    console.error("Usage: cleanup-retention.ts [--dry-run | --apply]")
    process.exitCode = 2
    return
  }
  await assertRuntimeRole("maintenance")
  const mode = args[0] === "--apply" ? "apply" : "dry-run"
  const summary = await cleanupRetention(mode)
  console.info("[retention]", JSON.stringify(summary))
  if (summary.failedTenants || summary.changedPolicies || (mode === "apply" && summary.pendingObjectDeletions)) {
    process.exitCode = 1
  }
}

run().catch(() => {
  console.error("Retention check failed. Check split roles, migrations and database availability.")
  process.exitCode = 1
}).finally(closePrisma)
