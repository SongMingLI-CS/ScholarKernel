import { ReservationRequired } from "@/lib/billing/reservation"
import { traced } from "@/lib/trace"
import { enforceRateLimit } from "@/lib/rate-limit"
import { after } from "next/server"
import { resolveUserIdFromRequest } from "@/lib/auth-user"
import { AgentJobRequestError, submitAgentJob } from "@/lib/agent-job-store"
import { canDispatchAgentJobs, dispatchAgentJob } from "@/lib/agent-queue"
import { parseJobSubmission } from "@/lib/agent-job-input"
import { jsonError, jsonOk, readBoundedTextDetailed, resolveMaxJsonBodyBytes } from "@/lib/api-utils"
import { appPath } from "@/lib/app-path"
import { jsonQuotaExceeded, QuotaExceededError } from "@/lib/billing/quota-gate"
import type { JobAccepted } from "@/lib/agent-job-protocol"

export const runtime = "nodejs"
export const maxDuration = 300

export async function POST(req: Request) {
  return traced("web.agent.submit", {}, () => handle(req))
}

async function handle(req: Request) {
  const userId = await resolveUserIdFromRequest(req)
  if (!userId) return jsonError("Unauthorized", 401)
  const limited = await enforceRateLimit(req, "agent", { userId })
  if (limited) return limited

  const key = req.headers.get("Idempotency-Key")
  if (key !== null && !/^[\x21-\x7e]{1,128}$/.test(key)) return jsonError("Invalid Idempotency-Key", 400)
  const read = await readBoundedTextDetailed(req, Math.min(resolveMaxJsonBodyBytes(), 1024 * 1024))
  if (!read.ok) return read.reason === "too_large" ? jsonError("Request body too large", 413) : jsonError("Invalid body", 400)
  const input = parseJobSubmission(read.text)
  if (!input) return jsonError("Invalid agent job configuration", 400)

  if (!canDispatchAgentJobs()) return jsonError("JobQueueDisabled", 503)
  try {
    const job = await submitAgentJob(userId, input, key, req.headers.get("X-Scholar-Reservation"))
    // Idempotent submission may find a job already requeued after a takeover.
    if (job.status === "pending") after(() => dispatchAgentJob({
      id: job.id, executionAttempt: job.executionAttempt, eventSequence: job.eventSequence,
      workerGeneration: job.workerGeneration,
    }, "run_job"))
    const response: JobAccepted = { jobId: job.id, status: job.status, streamUrl: appPath(`/api/agent/jobs/${job.id}/stream`) }
    return jsonOk(response, { status: 202, headers: { "Cache-Control": "no-store" } })
  } catch (error) {
    if (error instanceof ReservationRequired) return jsonOk({
      error: "ReservationRequired", reservation: error.reservation,
    }, { status: 428, headers: { "Cache-Control": "private, no-store" } })
    if (error instanceof QuotaExceededError) return jsonQuotaExceeded(error.message)
    if (error instanceof AgentJobRequestError) return jsonError(error.message, error.status)
    console.error("[agent jobs] submission failed")
    return jsonError("Agent job submission failed", 500)
  }
}
