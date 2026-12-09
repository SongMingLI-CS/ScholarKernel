import { resolveUserIdFromRequest } from "@/lib/auth-user"
import { cancelAgentJob } from "@/lib/agent-job-store"
import { abortExecutingJob } from "@/lib/agent-job-runner"
import { jobEventBus } from "@/lib/job-event-bus"
import { jsonError, jsonOk } from "@/lib/api-utils"

type Context = { params: Promise<{ id: string }> }

export async function POST(req: Request, { params }: Context) {
  const userId = await resolveUserIdFromRequest(req)
  if (!userId) return jsonError("Unauthorized", 401)
  const { id } = await params
  try {
    const result = await cancelAgentJob(id, userId)
    if (!result) return jsonError("Not found", 404)
    if (result.status === "cancelled") abortExecutingJob(id)
    if (result.event) await jobEventBus().publish(id, result.event)
    return jsonOk({ jobId: id, status: result.status }, { headers: { "Cache-Control": "no-store" } })
  } catch {
    console.error("[agent jobs] cancellation failed")
    return jsonError("Agent job cancellation failed", 500)
  }
}
