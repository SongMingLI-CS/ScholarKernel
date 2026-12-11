import Stripe from "stripe"
import { afterEach, beforeEach, expect, it, vi } from "vitest"

const record = vi.hoisted(() => vi.fn())
vi.mock("@/lib/billing/ledger", () => ({ recordPaymentTopup: record }))

const fixtureKey = "fixture-stripe-test-key"
const fixtureSigningSecret = "fixture-stripe-signing-secret"
const address = "https://example.test/api/billing/webhooks/stripe"
const stripe = new Stripe(fixtureKey)
const checkout = {
  id: "cs_test_123", object: "checkout.session", mode: "payment", payment_status: "paid", currency: "usd",
  client_reference_id: "user-test", amount_total: 500,
  metadata: { billingPurpose: "scholar_credit_topup", expectedUsdCents: "500" },
}

function payment(object: object = checkout, type = "checkout.session.completed") {
  const payload = JSON.stringify({ id: "evt_fixture", type, data: { object } })
  const signature = stripe.webhooks.generateTestHeaderString({ payload, secret: fixtureSigningSecret })
  return { payload, signature }
}

beforeEach(() => {
  vi.stubEnv("STRIPE_SECRET_KEY", fixtureKey)
  vi.stubEnv("STRIPE_WEBHOOK_SECRET", fixtureSigningSecret)
})
afterEach(() => vi.unstubAllEnvs())

it("rejects a modified payload with a genuine signature", async () => {
  const { POST } = await import("../webhooks/stripe/route")
  const { payload, signature } = payment()
  const response = await POST(new Request(address, { method: "POST", body: payload + " ", headers: { "stripe-signature": signature } }))
  expect(response.status).toBe(400)
  expect(record).not.toHaveBeenCalled()
})

it("uses verified paid USD checkout data for the idempotent credit", async () => {
  const { POST } = await import("../webhooks/stripe/route")
  const { payload, signature } = payment()
  const response = await POST(new Request(address, { method: "POST", body: payload, headers: { "stripe-signature": signature } }))
  expect(response.status).toBe(200)
  expect(record).toHaveBeenCalledWith({
    provider: "stripe", eventId: "evt_fixture", sessionId: "cs_test_123", userId: "user-test", amountMicroUsd: 5_000_000n,
  })
})

it("ignores unpaid checkouts", async () => {
  const { POST } = await import("../webhooks/stripe/route")
  const { payload, signature } = payment({ ...checkout, payment_status: "unpaid" })
  const response = await POST(new Request(address, { method: "POST", body: payload, headers: { "stripe-signature": signature } }))
  expect(response.status).toBe(200)
  expect(record).not.toHaveBeenCalled()
})
