import { enforceRateLimit } from "@/lib/rate-limit"
import { resolveUserIdFromRequest } from "@/lib/auth-user"
import { cancelAgentJob } from "@/lib/agent-job-store"
import { jobEventBus } from "@/lib/job-event-bus"
import { jsonError, jsonOk } from "@/lib/api-utils"

type Context = { params: Promise<{ id: string }> }

export async function POST(req: Request, { params }: Context) {
  const userId = await resolveUserIdFromRequest(req)
  if (!userId) return jsonError("Unauthorized", 401)
  const limited = await enforceRateLimit(req, "agent", { userId })
  if (limited) return limited
  const { id } = await params
  try {
    const result = await cancelAgentJob(id, userId)
    if (!result) return jsonError("Not found", 404)
    if (result.event) await jobEventBus().publish(id, result.event)
    return jsonOk({ jobId: id, status: result.status }, { headers: { "Cache-Control": "no-store" } })
  } catch {
    console.error("[agent jobs] cancellation failed")
    return jsonError("Agent job cancellation failed", 500)
  }
}
