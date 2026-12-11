import { jsonError, jsonOk, readBoundedTextDetailed } from "@/lib/api-utils"
import { BillingProviderConfigurationError, BillingWebhookVerificationError, verifyStripeWebhook } from "@/lib/billing/payment-provider"
import { recordPaymentTopup } from "@/lib/billing/ledger"

export const runtime = "nodejs"
const MAX_WEBHOOK_BYTES = 256 * 1024

export async function POST(req: Request) {
  const signature = req.headers.get("stripe-signature")
  if (!signature || signature.length > 2048) return jsonError("Missing or invalid Stripe signature", 400)
  const payload = await readBoundedTextDetailed(req, MAX_WEBHOOK_BYTES)
  if (!payload.ok) {
    return payload.reason === "too_large" ? jsonError("Webhook payload too large", 413) : jsonError("Invalid webhook payload", 400)
  }

  try {
    const payment = verifyStripeWebhook(payload.text, signature)
    if (payment) await recordPaymentTopup(payment)
    return jsonOk({ received: true })
  } catch (error) {
    if (error instanceof BillingWebhookVerificationError) return jsonError("Invalid Stripe webhook", 400)
    if (error instanceof BillingProviderConfigurationError) return jsonError("Stripe webhook is not configured", 503)
    console.error("[billing webhook] top-up commit failed")
    return jsonError("Unable to commit Stripe payment", 503)
  }
}
