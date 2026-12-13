import { enforceRateLimit } from "@/lib/rate-limit"
import { resolveUserIdFromRequest } from "@/lib/auth-user"
import { getAgentJobForUser } from "@/lib/agent-jobs"
import { jsonError, jsonOk } from "@/lib/api-utils"

type RouteCtx = { params: Promise<{ id: string }> }

export async function GET(req: Request, ctx: RouteCtx) {
  const userId = await resolveUserIdFromRequest(req)
  if (!userId) return jsonError("Unauthorized", 401)
  const limited = await enforceRateLimit(req, "agent", { userId })
  if (limited) return limited

  const { id } = await ctx.params
  const job = await getAgentJobForUser(id, userId)
  if (!job) return jsonError("Not found", 404)
  return jsonOk({
    id: job.id, userId: job.userId, status: job.status, input: job.input, provider: job.provider,
    checkpoint: job.checkpoint, result: job.result, error: job.error, errorMessage: job.errorMessage,
    createdAt: job.createdAt, updatedAt: job.updatedAt,
  }, { headers: { "Cache-Control": "no-store" } })
}
