import Stripe from "stripe"
import { appPath } from "@/lib/app-path"
import type { PaymentTopup } from "./ledger"

type CheckoutRequest = { userId: string; idempotencyKey: string; intentId?: string; expectedMicroUsd?: bigint }

export interface BillingProvider {
  createCheckout(request: CheckoutRequest): Promise<{ checkoutUrl: string; sessionId?: string }>
  resumeCheckout(sessionId: string, userId: string, intentId: string): Promise<{ checkoutUrl: string } | null>
  verifyWebhook(payload: string, signature: string): PaymentTopup | null
}

const PURPOSE = "scholar_credit_topup"

export class BillingProviderConfigurationError extends Error {}
export class BillingWebhookVerificationError extends Error {}

function getCheckoutConfiguration() {
  const price = process.env.STRIPE_TOPUP_PRICE_ID?.trim()
  const cents = process.env.STRIPE_TOPUP_USD_CENTS?.trim()
  const appOrigin = process.env.STRIPE_APP_ORIGIN?.trim()
  if (!process.env.STRIPE_WEBHOOK_SECRET?.trim() || !price?.startsWith("price_") || !cents || !/^[1-9]\d{0,7}$/.test(cents) || !appOrigin) {
    throw new BillingProviderConfigurationError()
  }
  let url: URL
  try {
    url = new URL(appOrigin)
  } catch {
    throw new BillingProviderConfigurationError()
  }
  const loopback = ["localhost", "127.0.0.1", "[::1]"].includes(url.hostname)
  if ((url.protocol !== "https:" && !(loopback && url.protocol === "http:")) ||
      url.pathname !== "/" || url.search || url.hash || url.username || url.password) {
    throw new BillingProviderConfigurationError()
  }
  return { appOrigin: url.origin, price, cents }
}

class StripeBillingProvider implements BillingProvider {
  constructor(private readonly stripe: Stripe) {}

  async resumeCheckout(sessionId: string, userId: string, intentId: string) {
    const session = await this.stripe.checkout.sessions.retrieve(sessionId)
    if (session.client_reference_id !== userId || session.metadata?.intentId !== intentId ||
        session.status !== "open" || !session.url) return null
    return { checkoutUrl: session.url }
  }

  async createCheckout({ userId, idempotencyKey, intentId, expectedMicroUsd }: CheckoutRequest) {
    const { appOrigin, price, cents } = getCheckoutConfiguration()
    if (expectedMicroUsd != null && expectedMicroUsd !== BigInt(cents) * 10_000n) throw new BillingProviderConfigurationError()
    const stripePrice = await this.stripe.prices.retrieve(price)
    if (!stripePrice.active || stripePrice.type !== "one_time" || stripePrice.billing_scheme !== "per_unit" ||
        stripePrice.currency !== "usd" || stripePrice.unit_amount !== Number(cents)) {
      throw new BillingProviderConfigurationError()
    }
    const home = new URL(appPath("/"), appOrigin)
    const success = new URL(home)
    success.searchParams.set("billing", "complete")
    const cancel = new URL(home)
    cancel.searchParams.set("billing", "cancelled")
    const session = await this.stripe.checkout.sessions.create({
      mode: "payment",
      currency: "usd",
      adaptive_pricing: { enabled: false },
      client_reference_id: userId,
      line_items: [{ price, quantity: 1 }],
      metadata: { billingPurpose: PURPOSE, expectedUsdCents: cents, ...(intentId ? { intentId } : {}) },
      success_url: success.toString(),
      cancel_url: cancel.toString(),
    }, { idempotencyKey: `topup:${userId}:${idempotencyKey}` })
    if (!session.url) throw new Error("StripeCheckoutUrlMissing")
    return { checkoutUrl: session.url, ...(intentId ? { sessionId: session.id } : {}) }
  }

  verifyWebhook(payload: string, signature: string): PaymentTopup | null {
    const secret = process.env.STRIPE_WEBHOOK_SECRET?.trim()
    if (!secret) throw new BillingProviderConfigurationError()

    let event: Stripe.Event
    try {
      event = this.stripe.webhooks.constructEvent(payload, signature, secret, 300)
    } catch {
      throw new BillingWebhookVerificationError()
    }
    if (event.type !== "checkout.session.completed" && event.type !== "checkout.session.async_payment_succeeded") return null

    const session = event.data.object
    if (session.metadata?.billingPurpose !== PURPOSE || session.payment_status !== "paid") return null
    const expected = session.metadata.expectedUsdCents
    if (session.object !== "checkout.session" || session.mode !== "payment" || session.currency !== "usd" ||
        !expected || !/^[1-9]\d{0,7}$/.test(expected) || Number(expected) !== session.amount_total ||
        !session.client_reference_id || !session.id?.startsWith("cs_") || !event.id?.startsWith("evt_")) {
      throw new BillingWebhookVerificationError()
    }
    return {
      provider: "stripe", eventId: event.id, sessionId: session.id, userId: session.client_reference_id,
      amountMicroUsd: BigInt(expected) * 10_000n,
      ...(session.metadata.intentId ? { intentId: session.metadata.intentId } : {}),
    }
  }
}

export function getBillingProvider(): BillingProvider {
  const key = process.env.STRIPE_SECRET_KEY?.trim()
  if (!key) throw new BillingProviderConfigurationError()
  return new StripeBillingProvider(new Stripe(key, { timeout: 8_000, maxNetworkRetries: 1 }))
}

export function verifyStripeWebhook(payload: string, signature: string) {
  return getBillingProvider().verifyWebhook(payload, signature)
}
