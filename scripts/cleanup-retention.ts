import { cleanupRetention } from "../src/lib/auth/privacy"
import { closePrisma } from "../src/lib/prisma"

cleanupRetention().then(pending => {
  console.info("[retention]", { pendingObjectDeletions: pending })
  if (pending) process.exitCode = 1
}).catch(() => {
  console.error("Retention cleanup failed. Retry the maintenance job.")
  process.exitCode = 1
}).finally(closePrisma)
