import "dotenv/config"
import { readWorkerHealth, workerIdentity } from "../../src/lib/ops/worker-health"

async function main() {
  const args = process.argv.slice(2)
  if (args.length > 1 || (args.length && args[0] !== "--self")) {
    console.error("Usage: npm run ops:worker-health [-- --self]")
    process.exitCode = 2
    return
  }
  // The container's exec-form CMD runs Node as PID 1. For a supervisor or
  // bare-metal deployment set a matching unique SK_WORKER_INSTANCE_ID.
  const health = await readWorkerHealth(args.length ? workerIdentity(1) : "")
  console.log(JSON.stringify(health))
  if (health.status !== "ready") process.exitCode = 1
}
void main()
