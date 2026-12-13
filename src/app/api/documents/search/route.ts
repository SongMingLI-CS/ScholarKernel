import { resolveUserIdFromRequest } from "@/lib/auth-user"
import { jsonError, jsonOk, parseJsonBody } from "@/lib/api-utils"
import { hybridSearch } from "@/lib/retrieval/hybrid-search"
import { enforceRateLimit } from "@/lib/rate-limit"

export async function POST(req: Request) {
  const userId = await resolveUserIdFromRequest(req)
  if (!userId) return jsonError("Unauthorized", 401)
  const limited = await enforceRateLimit(req, "parse", { userId })
  if (limited) return limited
  const body = await parseJsonBody<{ projectId: string; query: string; limit?: number; includeComparison?: boolean }>(req)
  if (typeof body?.projectId !== "string" || typeof body.query !== "string" || !body.query.trim() ||
      body.query.length > 4000 || (body.limit !== undefined && !Number.isSafeInteger(body.limit))) return jsonError("Invalid search", 400)
  const hits = await hybridSearch({ userId, projectId: body.projectId, query: body.query, limit: body.limit,
    includeComparison: body.includeComparison === true, signal: req.signal })
  return jsonOk({ hits })
}
