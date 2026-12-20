import { jobIdentifier } from "@/lib/agent-job-input"
import { conversationJobPage } from "@/lib/conversation-job-page"
import { isHostedMode } from "@/lib/deployment-mode"
import { enforceRateLimit } from "@/lib/rate-limit"
import { conversationOwnerWhere, resolveUserIdFromRequest } from "@/lib/auth-user"
import { withPersonalOrganization } from "@/lib/auth/tenant"
import { jsonError, jsonOk } from "@/lib/api-utils"
import { z } from "zod"

const filter = z.enum(["pending", "running", "waiting_approval", "done", "error", "cancelled"])

const filters = z.object({
  assistant: jobIdentifier.optional(),
  cursor: jobIdentifier.optional(),
  status: filter.optional(),
  recoverable: z.enum(["0", "1"]).optional(),
})

export async function GET(req: Request, ctx: { params: Promise<{ id: string }> }) {
  const userId = await resolveUserIdFromRequest(req)
  if (!userId) return jsonError("Unauthorized", 401)
  const limited = await enforceRateLimit(req, "agent", { userId })
  if (limited) return limited
  const { id } = await ctx.params
  const params = new URL(req.url).searchParams
  const parsed = filters.safeParse({
    assistant: params.get("assistantMessageId") ?? undefined,
    cursor: params.get("cursor") ?? undefined,
    status: params.get("status") ?? undefined,
    recoverable: params.get("recoverable") ?? undefined,
  })
  if (!parsed.success) return jsonError("Invalid filter", 400)
  return withPersonalOrganization(userId, async tx => {
    const conversation = await tx.conversation.findFirst({
      where: { id, ...conversationOwnerWhere(userId) }, select: { id: true },
    })
    if (!conversation) return jsonError("Not found", 404)
    const result = await conversationJobPage(tx, {
      ...parsed.data, userId, conversationId: id, hosted: isHostedMode(), recoverable: parsed.data.recoverable === "1",
    })
    if (!result) return jsonError("Not found", 404)
    return jsonOk(result, { headers: { "Cache-Control": "private, no-store" } })
  })
}
