import { afterEach, beforeEach, expect, it, vi } from "vitest"

const state = vi.hoisted(() => ({ resume: vi.fn(), begin: vi.fn(), bind: vi.fn(), auth: vi.fn(), billing: vi.fn(), price: vi.fn(), create: vi.fn() }))
vi.mock("@/lib/billing/payment-intent", () => ({ beginPayment: state.begin, bindPayment: state.bind }))
vi.mock("@/lib/auth-user", () => ({ resolveUserIdFromRequest: state.auth }))
vi.mock("@/lib/billing/token-audit", () => ({ ensureUserBilling: state.billing }))
vi.mock("stripe", () => ({ default: class {
  prices = { retrieve: state.price }
  checkout = { sessions: { create: state.create, retrieve: state.resume } }
} }))

const checkout = new Request("https://untrusted-origin.test/api/billing/checkout", {
  method: "POST", headers: { "Idempotency-Key": "checkout-one" },
})

beforeEach(() => {
  vi.clearAllMocks()
  vi.stubEnv("SCHOLAR_HOSTED_MODE", "1")
  vi.stubEnv("SCHOLAR_CHECKOUT_APPROVED", "1")
  state.begin.mockResolvedValue({ id: "intent", amountMicroUsd: 5000000n })
  state.bind.mockResolvedValue(true)
  vi.stubEnv("STRIPE_SECRET_KEY", "fixture-secret")
  vi.stubEnv("STRIPE_WEBHOOK_SECRET", "fixture-signing-secret")
  vi.stubEnv("STRIPE_TOPUP_PRICE_ID", "price_fixture")
  vi.stubEnv("STRIPE_TOPUP_USD_CENTS", "500")
  vi.stubEnv("STRIPE_APP_ORIGIN", "https://scholar.example.test")
  vi.stubEnv("NEXT_PUBLIC_BASE_PATH", "/scholar")
  state.auth.mockResolvedValue("owner")
  state.billing.mockResolvedValue({ billingMode: "hosted" })
  state.price.mockResolvedValue({ active: true, type: "one_time", currency: "usd", unit_amount: 500, billing_scheme: "per_unit" })
  state.create.mockResolvedValue({ id: "cs_fixture", url: "https://checkout.stripe.com/c/example" })
})
afterEach(() => vi.unstubAllEnvs())

it("binds the checkout to the authenticated user and configured subpath", async () => {
  const { POST } = await import("../checkout/route")
  const result = await POST(checkout)
  expect(result.status).toBe(201)
  expect(state.price).toHaveBeenCalledWith("price_fixture")
  expect(state.create).toHaveBeenCalledWith(expect.objectContaining({
    client_reference_id: "owner",
    adaptive_pricing: { enabled: false },
    success_url: "https://scholar.example.test/scholar/?billing=complete",
    line_items: [{ price: "price_fixture", quantity: 1 }],
  }), { idempotencyKey: "topup:owner:checkout-one" })
})

it("rejects unauthenticated users and price mismatches before creating a payment", async () => {
  const { POST } = await import("../checkout/route")
  state.auth.mockResolvedValueOnce(null)
  expect((await POST(checkout)).status).toBe(401)
  expect(state.price).not.toHaveBeenCalled()
  state.price.mockResolvedValueOnce({ active: true, type: "one_time", currency: "eur", unit_amount: 500, billing_scheme: "per_unit" })
  expect((await POST(checkout)).status).toBe(503)
  expect(state.create).not.toHaveBeenCalled()
})

it("keeps BYOK accounts from starting a Hosted payment", async () => {
  const { POST } = await import("../checkout/route")
  state.billing.mockResolvedValueOnce({ billingMode: "byok" })
  expect((await POST(checkout)).status).toBe(403)
  expect(state.create).not.toHaveBeenCalled()
})

it("rejects an unsigned rollout and never creates a second session on retry", async () => {
  const { POST } = await import("../checkout/route")
  vi.stubEnv("SCHOLAR_CHECKOUT_APPROVED", "")
  expect((await POST(checkout)).status).toBe(503)
  expect(state.begin).not.toHaveBeenCalled()
  vi.stubEnv("SCHOLAR_CHECKOUT_APPROVED", "1")
  state.begin.mockResolvedValue({ id: "intent", sessionId: "cs_fixture" })
  state.resume.mockResolvedValue({ status: "open", url: "https://checkout.invalid/existing",
    metadata: { intentId: "intent" }, client_reference_id: "owner" })
  const res = await POST(checkout)
  expect(res.status).toBe(200)
  expect(await res.json()).toEqual({ checkoutUrl: "https://checkout.invalid/existing" })
  state.resume.mockResolvedValue({ status: "complete" })
  expect((await POST(checkout)).status).toBe(409)
  expect(state.create).not.toHaveBeenCalled()
})
