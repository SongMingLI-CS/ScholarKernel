import { DEFAULT_USER_ID, resolveUserIdFromRequest } from "@/lib/auth-user"
import { getUserBillingMetrics } from "@/lib/billing/billing-metrics"
import { jsonError, jsonOk } from "@/lib/api-utils"
import { prisma } from "@/lib/prisma"

export async function GET(req: Request) {
  const userId = await resolveUserIdFromRequest(req)
  if (!userId) return jsonError("Unauthorized", 401)

  try {
    if (userId === DEFAULT_USER_ID) await prisma.user.createMany({ data: [{ id: userId }], skipDuplicates: true })
    const metrics = await getUserBillingMetrics(userId)
    return jsonOk(metrics, { headers: { "Cache-Control": "private, no-store" } })
  } catch {
    console.error("[GET /api/user/billing-metrics] read failed")
    return jsonError("Failed to load billing metrics", 500)
  }
}
