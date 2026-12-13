import { cleanupRetention } from "../src/lib/auth/privacy"
import { closePrisma } from "../src/lib/prisma"
import { assertRuntimeRole } from "../src/lib/ops/runtime-role"

assertRuntimeRole("maintenance").then(() => cleanupRetention()).then(pending => {
  console.info("[retention]", { pendingObjectDeletions: pending })
  if (pending) process.exitCode = 1
}).catch(() => {
  console.error("Retention cleanup failed. Retry the maintenance job.")
  process.exitCode = 1
}).finally(closePrisma)
