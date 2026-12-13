import { MockLanguageModelV3 } from "ai/test"
import { afterEach, expect, it, vi } from "vitest"
import { getBillingProvider, BillingProviderConfigurationError } from "../billing/payment-provider"
import { createModelPolicy } from "../llm/model-router"
import { kmsProvider } from "../kms"
import { objectStore } from "../storage/object-store"
import { closeTelemetry, startTelemetry } from "../telemetry.node"

const mock = vi.hoisted(() => ({
  auth: vi.fn(() => ({})), price: vi.fn(), checkout: vi.fn(), signedUrl: vi.fn(), storage: vi.fn(),
  model: vi.fn(), exporter: vi.fn(), start: vi.fn(), shutdown: vi.fn(), send: vi.fn(),
}))

vi.mock("next-auth", () => ({ default: mock.auth }))
vi.mock("@auth/prisma-adapter", () => ({ PrismaAdapter: () => ({}) }))
vi.mock("@/lib/prisma", () => ({ prisma: {} }))
vi.mock("@/lib/auth/credentials", () => ({ authorizeCredentials: vi.fn(), createOAuthUser: vi.fn() }))
vi.mock("@/lib/agent/llm-utils", () => ({ buildGenModelForActiveProvider: mock.model }))
vi.mock("stripe", () => ({
  default: class {
    prices = { retrieve: mock.price }
    checkout = { sessions: { create: mock.checkout } }
  },
}))
vi.mock("@aws-sdk/s3-request-presigner", () => ({ getSignedUrl: mock.signedUrl }))
vi.mock("@aws-sdk/client-s3", async importOriginal => ({
  ...await importOriginal<typeof import("@aws-sdk/client-s3")>(),
  S3Client: class { send = mock.storage },
}))
vi.mock("@aws-sdk/client-kms", async importOriginal => ({
  ...await importOriginal<typeof import("@aws-sdk/client-kms")>(),
  KMSClient: class { send = mock.send },
}))
vi.mock("@opentelemetry/sdk-node", () => ({
  NodeSDK: class { start = mock.start; shutdown = mock.shutdown },
}))
vi.mock("@opentelemetry/exporter-trace-otlp-http", () => ({
  OTLPTraceExporter: class { constructor() { mock.exporter() } },
}))

afterEach(() => {
  vi.unstubAllGlobals()
  vi.unstubAllEnvs()
})

it("registers all three login providers under the deployment prefix, including federated OIDC", async () => {
  vi.stubEnv("AUTH_SINGLE_USER", "0")
  vi.stubEnv("NEXT_PUBLIC_BASE_PATH", "/scholar")
  vi.stubEnv("OIDC_ISSUER", "https://identity.invalid")
  for (const key of ["OIDC_CLIENT_ID", "OIDC_CLIENT_SECRET", "GOOGLE_ID", "GOOGLE_SECRET", "GITHUB_ID", "GITHUB_SECRET"]) {
    vi.stubEnv(key, "test-only")
  }
  await import("../../auth")
  expect(mock.auth).toHaveBeenCalledWith(expect.objectContaining({
    basePath: "/scholar/api/auth",
    providers: expect.arrayContaining([
      expect.objectContaining({ id: "github" }),
      expect.objectContaining({ id: "google" }),
      expect.objectContaining({ id: "oidc", issuer: "https://identity.invalid", checks: ["pkce", "state", "nonce"] }),
    ]),
  }))
})

it("builds one-time USD Checkout with the deployment prefix, and refuses a mismatched Price before checkout", async () => {
  vi.stubEnv("STRIPE_SECRET_KEY", "fixture")
  vi.stubEnv("STRIPE_WEBHOOK_SECRET", "fixture")
  vi.stubEnv("STRIPE_TOPUP_PRICE_ID", "price_demo")
  vi.stubEnv("STRIPE_TOPUP_USD_CENTS", "500")
  vi.stubEnv("STRIPE_APP_ORIGIN", "https://app.invalid")
  vi.stubEnv("NEXT_PUBLIC_BASE_PATH", "/scholar")
  const price = { active: true, type: "one_time", currency: "usd", unit_amount: 500, billing_scheme: "per_unit" }
  mock.price.mockResolvedValueOnce({ ...price, unit_amount: 1000 }).mockResolvedValueOnce(price)
  mock.checkout.mockResolvedValue({ url: "https://checkout.invalid/session" })
  const provider = getBillingProvider()
  const request = { userId: "sample", idempotencyKey: "attempt" }
  await expect(provider.createCheckout(request)).rejects.toBeInstanceOf(BillingProviderConfigurationError)
  expect(mock.checkout).not.toHaveBeenCalled()
  await expect(provider.createCheckout(request)).resolves.toEqual({ checkoutUrl: "https://checkout.invalid/session" })
  expect(mock.checkout).toHaveBeenCalledWith(expect.objectContaining({
    mode: "payment", currency: "usd", line_items: [{ price: "price_demo", quantity: 1 }],
    success_url: "https://app.invalid/scholar/?billing=complete", cancel_url: "https://app.invalid/scholar/?billing=cancelled",
  }), { idempotencyKey: "topup:sample:attempt" })
})

it("binds size, content type and create-only conditions in the 5-minute S3 upload signature", async () => {
  vi.stubEnv("S3_BUCKET", "fixture")
  const store = objectStore()
  mock.signedUrl.mockResolvedValueOnce("https://objects.invalid/presigned")
  await store.signUpload("sample", "application/pdf", 12)
  expect(mock.signedUrl).toHaveBeenCalledWith(expect.anything(), expect.objectContaining({
    input: { Bucket: "fixture", Key: "sample", ContentLength: 12, ContentType: "application/pdf", IfNoneMatch: "*" },
  }), { expiresIn: 300, signableHeaders: new Set(["content-type", "content-length", "if-none-match"]) })
  mock.storage.mockResolvedValueOnce({ ContentLength: 11, ContentType: "application/pdf" })
  await expect(store.matches("sample", "application/pdf", 12)).resolves.toBe(false)
})

it("passes only the data key and configured key id to AWS KMS", async () => {
  vi.stubEnv("AWS_KMS_KEY_ID", "sample-key")
  vi.stubEnv("AWS_REGION", "sample-region")
  const key = Buffer.alloc(32, 5)
  const encrypted = Buffer.from("wrapped")
  mock.send.mockResolvedValueOnce({ CiphertextBlob: encrypted }).mockResolvedValueOnce({ Plaintext: key })
  const kms = kmsProvider("aws")
  const wrapped = await kms.wrap(key)
  await expect(kms.unwrap(wrapped)).resolves.toEqual(key)
  expect(mock.send.mock.calls.map(([command]) => command.input)).toEqual([
    { KeyId: "sample-key", Plaintext: key }, { KeyId: "sample-key", CiphertextBlob: encrypted },
  ])
})

it.each(["vault", "gcp"])("wraps and unwraps a random-size-equivalent fixture through %s HTTP contracts", async provider => {
  const key = Buffer.alloc(32, 6)
  const resource = "projects/test/locations/us/keyRings/ring/cryptoKeys/fixture"
  vi.stubEnv("GCP_KMS_KEY_NAME", resource)
  vi.stubEnv("GCP_KMS_ACCESS_TOKEN", "fixture")
  vi.stubEnv("VAULT_ADDR", "https://vault.invalid")
  vi.stubEnv("VAULT_TRANSIT_KEY", "fixture")
  vi.stubEnv("VAULT_TOKEN", "fixture")
  const vault = provider === "vault"
  const response = (data: object) => Response.json(vault ? { data } : data)
  const transport = vi.fn<typeof fetch>()
    .mockResolvedValueOnce(response({ ciphertext: "wrapped" }))
    .mockResolvedValueOnce(response({ plaintext: key.toString("base64") }))
    .mockResolvedValueOnce(response({ plaintext: "dG9vLXNob3J0" }))
  vi.stubGlobal("fetch", transport)
  const kms = kmsProvider(provider)
  const wrapped = await kms.wrap(key)
  await expect(kms.unwrap(wrapped)).resolves.toEqual(key)
  await expect(kms.unwrap(wrapped)).rejects.toThrow("Invalid KMS data key")
  const [[endpoint, options]] = transport.mock.calls
  expect(endpoint).toBe(vault ? "https://vault.invalid/v1/transit/encrypt/fixture" : "https://cloudkms.googleapis.com/v1/" + resource + ":encrypt")
  expect(new Headers(options?.headers).get(vault ? "x-vault-token" : "authorization")).toBe(vault ? "fixture" : "Bearer fixture")
  expect(JSON.parse(String(options?.body))).toEqual({ plaintext: key.toString("base64") })
})

it("selects the backup on a pre-stream 503 but never replays an already opened stream", async () => {
  const policy = { planner: [
    { providerId: "openai", model: "primary" }, { providerId: "google", model: "backup" },
  ] }
  vi.stubEnv("LLM_MODEL_ROUTES", JSON.stringify(policy))
  vi.stubEnv("OPENAI_API_KEYS", "fixture-a,fixture-b")
  vi.stubEnv("GOOGLE_API_KEYS", "")
  vi.spyOn(console, "warn").mockImplementation(() => {})
  const unavailable = Object.assign(new Error("unavailable"), { statusCode: 503 })
  const primary = new MockLanguageModelV3({ modelId: "primary", doStream: async () => { throw unavailable } })
  const backup = new MockLanguageModelV3({
    modelId: "backup", doStream: async () => ({ stream: new ReadableStream({ start(c) { c.error(unavailable) } }) }),
  })
  mock.model.mockReturnValueOnce(primary).mockReturnValueOnce(backup)
  const selected = createModelPolicy({ google: "fixture-main" })("planner", primary)
  if (typeof selected === "string" || selected.specificationVersion !== "v3") throw new Error("unexpected model type")
  const response = await selected.doStream({ prompt: [] })
  await expect(response.stream.getReader().read()).rejects.toThrow("unavailable")
  expect(mock.model.mock.calls.map(([, keys]) => keys)).toEqual([{ openai: "fixture-a" }, { google: "fixture-main" }])
  expect(selected.modelId).toBe("backup")
})

it("starts a single OTLP exporter only when configured and shuts it down", async () => {
  vi.stubEnv("OTEL_EXPORTER_OTLP_ENDPOINT", "")
  vi.stubEnv("OTEL_EXPORTER_OTLP_TRACES_ENDPOINT", "")
  startTelemetry()
  expect(mock.exporter).not.toHaveBeenCalled()
  vi.stubEnv("OTEL_EXPORTER_OTLP_TRACES_ENDPOINT", "https://collector.invalid/v1/traces")
  startTelemetry()
  startTelemetry()
  expect(mock.exporter).toHaveBeenCalledOnce()
  expect(mock.start).toHaveBeenCalledOnce()
  await closeTelemetry()
  expect(mock.shutdown).toHaveBeenCalledOnce()
})
