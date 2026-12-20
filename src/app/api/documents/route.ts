import { resolveUserIdFromRequest } from "@/lib/auth-user"
import { jsonError, jsonOk, resolveMaxJsonBodyBytes } from "@/lib/api-utils"
import { withOrganization } from "@/lib/auth/rbac"
import { enforceRateLimit } from "@/lib/rate-limit"

const statuses = ["uploading", "queued", "processing", "ready", "failed"]
const codes = new Set(["invalid_source", "extract_failed", "embedding_failed", "index_failed", "lease_expired", "policy_changed"])
export async function GET(req: Request) {
  const userId = await resolveUserIdFromRequest(req)
  if (!userId) return jsonError("Unauthorized", 401)
  const limited = await enforceRateLimit(req, "library", { userId })
  if (limited) return limited
  const params = new URL(req.url).searchParams
  const projectId = params.get("projectId")
  const status = params.get("status")
  const cursor = params.get("cursor")
  const limit = Number(params.get("limit") ?? 20)
  if (!projectId || projectId.length > 128 || (status && !statuses.includes(status)) ||
    (cursor && cursor.length > 160) || !Number.isInteger(limit) || limit < 1 || limit > 50) return jsonError("Invalid query", 400)
  try {
    return await withOrganization(userId, userId, "read", async tx => {
      const owner = { userId, organizationId: userId }
      if (!await tx.project.findFirst({ where: { ...owner, id: projectId }, select: { id: true } })) return jsonError("Not found", 404)
      const where = { ...owner, projectId }
      const anchor = cursor && await tx.libraryDocument.findFirst({
        where: { ...where, id: cursor }, select: { id: true, createdAt: true },
      })
      if (cursor && !anchor) return jsonError("Not found", 404)
      const rows = await tx.libraryDocument.findMany({
        where: { ...where, ...(status && { status }), ...(anchor && { OR: [
          { createdAt: { lt: anchor.createdAt } }, { createdAt: anchor.createdAt, id: { lt: anchor.id } },
        ] }) },
        orderBy: [{ createdAt: "desc" }, { id: "desc" }], take: limit + 1,
        select: { id: true, title: true, status: true, updatedAt: true, ingestGeneration: true, ingestRetryAt: true, ingestError: true },
      })
      const groups = await tx.libraryDocument.groupBy({ by: ["status"], where, _count: { _all: true } })
      const counts = Object.fromEntries(groups.filter(g => statuses.includes(g.status)).map(g => [g.status, g._count._all]))
      const items = rows.slice(0, limit).map(({ ingestGeneration, ingestRetryAt, ingestError, ...row }) => ({
        ...row, generation: ingestGeneration, retryAt: ingestRetryAt,
        errorCode: ingestError && codes.has(ingestError) ? ingestError : null,
        canConfirm: row.status === "uploading", canRetry: row.status === "failed" && ingestError !== "invalid_source",
      }))
      return jsonOk({ items, counts, nextCursor: rows.length > limit ? items.at(-1)?.id : null,
        maxJsonBytes: resolveMaxJsonBodyBytes(), fileHosting: process.env.PROJECT_FILE_HOSTING !== "0" },
        { headers: { "Cache-Control": "private, no-store" } })
    })
  } catch (error) {
    return error instanceof Error && error.message === "Forbidden" ? jsonError("Not found", 404) : jsonError("Library unavailable", 503)
  }
}
