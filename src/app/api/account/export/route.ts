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
          billing: { select: {
            balanceMicroUsd: true, heldMicroUsd: true, billingMode: true, cycleResetAt: true,
            planTier: true, tokenQuota: true, tokenUsed: true, totalSpent: true, updatedAt: true,
          } },
          providerCalls: { select: {
            id: true, jobId: true, executionAttempt: true, workerGeneration: true, role: true,
            stepKey: true, provider: true, model: true, startedAt: true,
              maxOutputTokens: true, outputLimitPolicyVersion: true,
          } },
          tokenAuditLogs: { select: {
            id: true, jobId: true, modelUsed: true, inputTokens: true, outputTokens: true,
            calculatedCost: true, calculatedCostMicroUsd: true, estimatedCostMicroUsd: true,
            executionAttempt: true, callId: true, priceVersion: true, priceSource: true,
            canonicalModel: true, measurement: true, outcome: true, ttftMs: true, createdAt: true,
          } },
        },
      })
      const projects = await tx.project.findMany({
        where: { userId, organizationId: userId },
        // Do not turn new processing/checkpoint columns into export fields by default.
        select: { id: true, name: true, createdAt: true, documents: {
          where: { userId, organizationId: userId },
          select: {
            id: true, title: true, mimeType: true, size: true, doi: true, arxivId: true, content: true,
            sections: true, formulas: true, status: true, createdAt: true, updatedAt: true,
            chunks: {
              orderBy: { ordinal: "asc" },
              select: { id: true, ordinal: true, text: true, page: true, pageBasis: true, bbox: true, sectionTitle: true },
            },
          },
        } },
      })
      const ledger = await tx.billingLedger.findMany({
        where: { userId },
        select: {
          id: true, jobId: true, executionAttempt: true, type: true, amountMicroUsd: true,
          heldDeltaMicroUsd: true, balanceAfterMicroUsd: true, heldAfterMicroUsd: true, createdAt: true,
        },
      })
      await audit(tx, { orgId: userId, actorId: userId, action: "export", resourceType: "User", resourceId: userId }, req)
      const paymentIntents = await tx.paymentIntent.findMany({
        where: { userId }, select: { id: true, status: true, amountMicroUsd: true, createdAt: true, updatedAt: true, reviewAt: true },
      })
      return { account, projects, ledger, paymentIntents }
    }, { timeout: 15_000, isolationLevel: "RepeatableRead" })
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
