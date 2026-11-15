import { jsonError, jsonOk, parseJsonBody } from "@/lib/api-utils"
import { resolveUserIdFromRequest } from "@/lib/auth-user"
import { searchConversationDocumentChunks } from "@/lib/document/search-conversation-chunks"

type RouteCtx = { params: Promise<{ id: string }> }
type SearchBody = { query?: unknown; topK?: unknown }

export async function POST(req: Request, ctx: RouteCtx) {
  const userId = await resolveUserIdFromRequest(req)
  if (!userId) return jsonError("Unauthorized", 401)

  const { id: conversationId } = await ctx.params
  const body = await parseJsonBody<SearchBody>(req)
  if (typeof body?.query !== "string" || !body.query.trim() || body.query.length > 1000) {
    return jsonError("Invalid query", 400)
  }
  const topK = typeof body.topK === "number" && Number.isInteger(body.topK) ? body.topK : 8
  if (topK < 1 || topK > 20) return jsonError("Invalid topK", 400)

  try {
    const result = await searchConversationDocumentChunks(userId, conversationId, body.query, topK)
    return jsonOk(result)
  } catch (error) {
    console.error("[POST /api/conversations/[id]/documents/search]", error)
    return jsonError("Local document search failed", 500)
  }
}
