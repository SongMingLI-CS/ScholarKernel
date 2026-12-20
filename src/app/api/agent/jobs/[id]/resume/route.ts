import { ReservationRequired } from "@/lib/billing/reservation"
import { enforceRateLimit } from "@/lib/rate-limit"
import { after } from "next/server"
import { jsonError, jsonOk, parseJsonBody } from "@/lib/api-utils"
import { appPath } from "@/lib/app-path"
import { resolveUserIdFromRequest } from "@/lib/auth-user"
import { AgentJobRequestError, resumeAgentJob } from "@/lib/agent-job-store"
import { canDispatchAgentJobs, dispatchAgentJob } from "@/lib/agent-queue"
import { jsonQuotaExceeded, QuotaExceededError } from "@/lib/billing/quota-gate"

export const runtime = "nodejs"
export const maxDuration = 300

export async function POST(req: Request, { params }: { params: Promise<{ id: string }> }) {
  const userId = await resolveUserIdFromRequest(req)
  if (!userId) return jsonError("Unauthorized", 401)
  const limited = await enforceRateLimit(req, "agent", { userId })
  if (limited) return limited
  const { id } = await params
  if (!canDispatchAgentJobs()) return jsonError("JobQueueDisabled", 503)
  try {
    const body = req.body ? await parseJsonBody<{ expectedAttempt?: number }>(req, 1024) : {}
    if (!body || (body.expectedAttempt !== undefined && (!Number.isSafeInteger(body.expectedAttempt) || body.expectedAttempt < 1))) {
      return jsonError("Invalid attempt", 400)
    }
    const job = await resumeAgentJob(id, userId, body.expectedAttempt, req.headers.get("X-Scholar-Reservation"))
    if (!job) return jsonError("Not found", 404)
    after(() => dispatchAgentJob({
      id: job.id, executionAttempt: job.executionAttempt, eventSequence: job.eventSequence,
    }, "resume_job"))
    return jsonOk({
      jobId: job.id, status: "pending", attempt: job.executionAttempt, afterSeq: job.attemptStartSequence,
      streamUrl: appPath(`/api/agent/jobs/${job.id}/stream`),
    }, { status: 202, headers: { "Cache-Control": "no-store" } })
  } catch (error) {
    if (error instanceof ReservationRequired) return jsonOk({
      error: "ReservationRequired", reservation: error.reservation,
    }, { status: 428, headers: { "Cache-Control": "private, no-store" } })
    if (error instanceof QuotaExceededError) return jsonQuotaExceeded(error.message)
    if (error instanceof AgentJobRequestError) return jsonError(error.message, error.status)
    console.error("[agent jobs] resume failed")
    return jsonError("Agent job resume failed", 500)
  }
}
