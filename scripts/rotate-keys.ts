import { closePrisma } from "../src/lib/prisma"
import { rotateRuntimeKeys } from "../src/lib/ops/rotation"
import { assertRuntimeRole } from "../src/lib/ops/runtime-role"

async function run() {
  await assertRuntimeRole("maintenance")
  const args = process.argv.slice(2)
  if (args.length > 1 || (args[0] && !["--apply", "--verify"].includes(args[0]))) {
    throw new Error("InvalidArguments")
  }
  const apply = args[0] === "--apply"
  if (apply && !(process.env.ENCRYPTION_SECRET ?? process.env.DATABASE_ENCRYPTION_KEY)?.trim()) {
    // An operator must never re-encrypt a production setting with the local development fallback.
    throw new Error("MissingMasterKey")
  }
  const summary = await rotateRuntimeKeys(apply)
  console.info("[key rotation]", { mode: apply ? "apply" : "verify", ...summary })
  if (summary.pending || summary.conflicts) process.exitCode = 1
}

run().catch(() => {
  console.error("Key rotation failed. Keep prior keys and inspect configuration before retrying.")
  process.exitCode = 1
}).finally(closePrisma)
