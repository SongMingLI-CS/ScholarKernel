import { beginPayment, bindPayment } from "@/lib/billing/payment-intent"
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
  if (process.env.SCHOLAR_CHECKOUT_APPROVED !== "1") return jsonError("New payments are disabled", 503)
  const cents = process.env.STRIPE_TOPUP_USD_CENTS?.trim()
  if (!cents || !/^[1-9]\d{0,7}$/.test(cents)) return jsonError("Checkout is not configured", 503)
  try {
    const account = await ensureUserBilling(userId)
    if (account.billingMode !== "hosted") return jsonError("Checkout requires a Hosted billing account", 403)
    const provider = getBillingProvider()
    const intent = await beginPayment(userId, key, BigInt(cents) * 10_000n)
    if (!intent) return jsonError("Payment requires reconciliation", 409)
    const headers = { "Cache-Control": "no-store" }
    if (intent.sessionId) {
      const resumed = await provider.resumeCheckout(intent.sessionId, userId, intent.id)
      return resumed ? jsonOk(resumed, { status: 200, headers }) : jsonError("Payment session is no longer open", 409)
    }
    const checkout = await provider.createCheckout({
      userId, idempotencyKey: key, intentId: intent.id, expectedMicroUsd: intent.amountMicroUsd,
    })
    if (!checkout.sessionId || !await bindPayment(userId, intent.id, checkout.sessionId)) {
      return jsonError("Check the existing payment before retrying", 409)
    }
    return jsonOk({ checkoutUrl: checkout.checkoutUrl }, { status: 201, headers })
  } catch (error) {
    if (error instanceof BillingProviderConfigurationError) return jsonError("Checkout is not configured", 503)
    console.error("[billing checkout] provider request failed")
    return jsonError("Checkout provider unavailable", 502)
  }
}
