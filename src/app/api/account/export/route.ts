import { jsonError } from "@/lib/api-utils"
import { resolveUserIdFromRequest } from "@/lib/auth-user"
import { isAuthEnabled } from "@/lib/session-auth"
import { withOrganization } from "@/lib/auth/rbac"
import { audit } from "@/lib/auth/audit"

export async function GET(req: Request) {
  const userId = await resolveUserIdFromRequest(req)
  if (!isAuthEnabled() || !userId) return jsonError("Unauthorized", 401)
  try {
    const data = await withOrganization(userId, userId, "read", async tx => {
      const account = await tx.user.findUniqueOrThrow({
        where: { id: userId },
        select: {
          id: true, email: true, name: true, image: true, emailVerified: true,
          settings: { select: { theme: true, updatedAt: true } }, memberships: true,
          conversations: { include: { messages: true, documents: true } },
          agentJobs: { select: { id: true, input: true, status: true, createdAt: true, result: true } },
          billing: true, tokenAuditLogs: true,
        },
      })
      const projects = await tx.project.findMany({
        where: { userId }, include: { documents: { where: { userId }, include: { chunks: true } } },
      })
      const ledger = await tx.billingLedger.findMany({ where: { userId }, omit: { metadata: true } })
      await audit(tx, { orgId: userId, actorId: userId, action: "export", resourceType: "User", resourceId: userId }, req)
      return { account, projects, ledger }
    })
    return new Response(JSON.stringify(data, (_, value) => typeof value === "bigint" ? String(value) : value), {
      headers: {
        "Content-Type": "application/json; charset=utf-8", "Cache-Control": "private, no-store",
        "Content-Disposition": 'attachment; filename="scholarkernel-account.json"',
      },
    })
  } catch {
    console.error("[privacy] Export failed")
    return jsonError("Export failed", 503)
  }
}
