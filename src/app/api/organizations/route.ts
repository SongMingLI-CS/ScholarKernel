import { randomUUID } from "node:crypto"
import { z } from "zod"
import { jsonError, jsonOk, parseJsonBody } from "@/lib/api-utils"
import { audit } from "@/lib/auth/audit"
import { withOrganization } from "@/lib/auth/rbac"
import { resolveUserIdFromRequest } from "@/lib/auth-user"
import { authMode } from "@/lib/auth/config"
import { prisma } from "@/lib/prisma"
import { withPersonalOrganization } from "@/lib/auth/tenant"
import { enforceRateLimit } from "@/lib/rate-limit"

const id = z.string().min(1).max(128)
const create = z.object({ name: z.string().trim().min(1).max(100) }).strict()
const change = z.union([
  z.object({
    organizationId: id, userId: id,
    role: z.enum(["owner", "admin", "researcher", "viewer", "remove"]),
  }).strict(),
  z.object({
    organizationId: id, retentionDays: z.number().int().min(1).max(36500).nullable(),
    allowedProviders: z.array(z.enum(["openai", "google", "anthropic", "deepseek_openai_compat", "ollama"])).max(5),
  }).strict(),
])

export async function GET(req: Request) {
  const userId = await resolveUserIdFromRequest(req)
  if (!userId || authMode() !== "multi") return jsonError("Unauthorized", 401)
  const organizations = await withPersonalOrganization(userId, tx => tx.organizationMember.findMany({
    where: { userId },
    select: { organizationId: true, role: true, organization: {
      select: { name: true, allowedProviders: true, retentionDays: true },
    } },
  }))
  return jsonOk({ organizations }, { headers: { "Cache-Control": "private, no-store" } })
}

export async function POST(req: Request) {
  const userId = await resolveUserIdFromRequest(req)
  if (!userId || authMode() !== "multi") return jsonError("Unauthorized", 401)
  const limited = await enforceRateLimit(req, "agent", { userId })
  if (limited) return limited
  const input = create.safeParse(await parseJsonBody(req, 4096))
  if (!input.success) return jsonError("Invalid organization", 400)
  const orgId = randomUUID()
  const result = await prisma.$transaction(async tx => {
    await tx.$queryRaw`SELECT set_config('app.current_org_id', ${orgId}, true)`
    const org = await tx.organization.create({
      data: {
        id: orgId, name: input.data.name, members: { create: { userId, role: "owner" } },
        workspaces: { create: { name: input.data.name } },
      },
      select: { id: true, name: true },
    })
    await audit(tx, { orgId, actorId: userId, action: "create", resourceType: "Organization", resourceId: orgId }, req)
    return org
  })
  return jsonOk(result, { status: 201 })
}

export async function PATCH(req: Request) {
  const actorId = await resolveUserIdFromRequest(req)
  if (!actorId || authMode() !== "multi") return jsonError("Unauthorized", 401)
  const limited = await enforceRateLimit(req, "agent", { userId: actorId })
  if (limited) return limited
  const input = change.safeParse(await parseJsonBody(req, 4096))
  if (!input.success) return jsonError("Invalid organization update", 400)
  const data = input.data
  const orgId = data.organizationId
  try {
    // Only owners change policies, grant membership or transfer ownership.
    return await withOrganization(actorId, orgId, "manage", async (tx, role) => {
      if (role !== "owner") return jsonError("Forbidden", 403)
      if ("role" in data) {
        const { userId, role: next } = data
        const org = await tx.organization.findUniqueOrThrow({ where: { id: orgId } })
        if (org.personalUserId || userId === actorId) return jsonError("Forbidden", 403)
        const key = { organizationId: orgId, userId }
        const where = { organizationId_userId: key }
        const existing = await tx.organizationMember.findUnique({ where })
        if (existing?.role === "owner") return jsonError("Forbidden", 403)
        if (next === "remove") {
          await tx.organizationMember.deleteMany({ where: key })
        } else {
          if (next === "owner") {
            if (!existing) return jsonError("Member required", 409)
            await tx.organizationMember.update({
              where: { organizationId_userId: { organizationId: orgId, userId: actorId } }, data: { role: "admin" },
            })
          }
          await tx.organizationMember.upsert({ where, update: { role: next }, create: { ...key, role: next } })
        }
        await audit(tx, { orgId, actorId, action: "membership", resourceType: "OrganizationMember",
          resourceId: userId, metadata: { role: next } }, req)
      } else {
        const { retentionDays, allowedProviders } = data
        await tx.organization.update({ where: { id: orgId }, data: { retentionDays, allowedProviders } })
        await audit(tx, { orgId, actorId, action: "policy", resourceType: "Organization",
          resourceId: orgId, metadata: { retentionDays, allowedProviders } }, req)
      }
      return jsonOk({ ok: true })
    })
  } catch (error) {
    if (error instanceof Error && error.message === "Forbidden") return jsonError("Forbidden", 403)
    if (error instanceof Error && "code" in error && error.code === "P2003") return jsonError("Invalid member", 400)
    throw error
  }
}
