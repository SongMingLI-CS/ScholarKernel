import { resolveUserIdFromRequest } from "@/lib/auth-user"
import { jsonError, jsonOk, parseJsonBody } from "@/lib/api-utils"
import { withOrganization } from "@/lib/auth/rbac"
import { enforceRateLimit } from "@/lib/rate-limit"

export async function GET(req: Request) {
  const userId = await resolveUserIdFromRequest(req)
  if (!userId) return jsonError("Unauthorized", 401)
  const projects = await withOrganization(userId, userId, "read", tx => tx.project.findMany({
    where: { userId }, select: { id: true, name: true, _count: { select: { documents: true } } },
    orderBy: { createdAt: "desc" }, take: 200,
  }))
  return jsonOk({ projects })
}

export async function POST(req: Request) {
  const userId = await resolveUserIdFromRequest(req)
  if (!userId) return jsonError("Unauthorized", 401)
  const limited = await enforceRateLimit(req, "parse", { userId })
  if (limited) return limited
  const body = await parseJsonBody<{ name?: string }>(req)
  const name = typeof body?.name === "string" ? body.name.trim() : ""
  if (!name || name.length > 128) return jsonError("Invalid name", 400)
  return jsonOk(await withOrganization(userId, userId, "write", tx => tx.project.upsert({
    where: { userId_name: { userId, name } }, create: { userId, name }, update: {}, select: { id: true, name: true },
  })))
}
