import { enforceRateLimit } from "@/lib/rate-limit"
import { resolveUserIdFromRequest } from "@/lib/auth-user"
import { jsonError, jsonOk } from "@/lib/api-utils"
import { isHostedMode } from "@/lib/deployment-mode"
import { ensureUserBilling } from "@/lib/billing/token-audit"
import { BillingProviderConfigurationError, getBillingProvider } from "@/lib/billing/payment-provider"

export const runtime = "nodejs"

export async function POST(req: Request) {
  if (!isHostedMode()) return jsonError("Hosted checkout is unavailable", 404)
  const userId = await resolveUserIdFromRequest(req)
  if (!userId) return jsonError("Unauthorized", 401)
  const limited = await enforceRateLimit(req, "checkout", { userId })
  if (limited) return limited

  const key = req.headers.get("Idempotency-Key")
  if (!key || !/^[A-Za-z0-9_-]{1,80}$/.test(key)) return jsonError("A valid Idempotency-Key is required", 400)
  try {
    const account = await ensureUserBilling(userId)
    if (account.billingMode !== "hosted") return jsonError("Checkout requires a Hosted billing account", 403)
    const checkout = await getBillingProvider().createCheckout({ userId, idempotencyKey: key })
    return jsonOk(checkout, { status: 201, headers: { "Cache-Control": "no-store" } })
  } catch (error) {
    if (error instanceof BillingProviderConfigurationError) return jsonError("Checkout is not configured", 503)
    console.error("[billing checkout] provider request failed")
    return jsonError("Checkout provider unavailable", 502)
  }
}
