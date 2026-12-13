import { assertEncryptionSecretForProduction } from "@/lib/crypto-server"
import { ensureLogsDir } from "@/lib/logs.node"
import { startTelemetry, closeTelemetry } from "@/lib/telemetry.node"
import { assertRuntimeRole } from "@/lib/ops/runtime-role"

export async function register() {
  try {
    assertEncryptionSecretForProduction()
    await assertRuntimeRole("web")
  } catch {
    // Next standalone can log a rejected register() yet leave its listener alive.
    // Never serve requests or print database diagnostics on a failed startup gate.
    console.error("[web] startup refused; check encryption, Redis and database role configuration")
    process.exit(1)
  }
  ensureLogsDir()
  startTelemetry()
  if (process.env.NEXT_MANUAL_SIG_HANDLE !== "1") return

  let draining = false
  async function shutdown() {
    if (draining) return
    draining = true
    process.env.SK_DRAINING = "1"
    const timeout = setTimeout(() => process.exit(1), 25_000)
    timeout.unref()
    try {
      // Stop advertising readiness while current requests finish dispatching durable rows.
      await new Promise(resolve => setTimeout(resolve, 3000))
      const [{ closeAgentQueue }, { closeDocumentQueue }, { closeJobEventBus }, { closeRateLimiter }, { closePrisma }] =
        await Promise.all([import("@/lib/agent-queue"), import("@/lib/document/worker"),
          import("@/lib/job-event-bus"), import("@/lib/rate-limit"), import("@/lib/prisma")])
      await Promise.all([closeAgentQueue(), closeDocumentQueue()])
      closeJobEventBus()
      closeRateLimiter()
      await Promise.all([closePrisma(), closeTelemetry()])
      process.exit(0)
    } catch {
      console.error("[shutdown] resource drain failed")
      process.exit(1)
    }
  }
  process.once("SIGTERM", shutdown)
  process.once("SIGINT", shutdown)
}
