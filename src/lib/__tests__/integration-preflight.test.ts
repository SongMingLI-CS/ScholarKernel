import { spawnSync } from "node:child_process"
import { describe, expect, it, vi } from "vitest"
import { checkIntegrations, integrations } from "../integration-preflight"

const local = { ENCRYPTION_SECRET: "local-test-only" }
const oauth = {
  AUTH_SECRET: "test-only-auth", NEXT_PUBLIC_BASE_PATH: "/scholar",
  AUTH_URL: "https://app.invalid/scholar/api/auth", GITHUB_ID: "client", GITHUB_SECRET: "fixture",
}
const hosted = {
  ...local, ...oauth, SCHOLAR_HOSTED_MODE: "1",
  GOOGLE_ID: "client", GOOGLE_SECRET: "fixture", OIDC_ISSUER: "https://sso.invalid/issuer",
  OIDC_CLIENT_ID: "client", OIDC_CLIENT_SECRET: "fixture",
  STRIPE_SECRET_KEY: "fixture", STRIPE_WEBHOOK_SECRET: "fixture", STRIPE_TOPUP_PRICE_ID: "price_demo",
  STRIPE_TOPUP_USD_CENTS: "500", STRIPE_APP_ORIGIN: "https://app.invalid",
  KMS_PROVIDER: "aws", AWS_KMS_KEY_ID: "demo", AWS_REGION: "example-region-1",
  S3_BUCKET: "demo", S3_ENDPOINT: "https://objects.invalid",
  LAYOUT_PARSER_URL: "https://parser.invalid/layout", EMBEDDING_API_URL: "https://embed.invalid/embeddings",
  RERANK_API_URL: "https://rerank.invalid/rerank", OTEL_EXPORTER_OTLP_ENDPOINT: "https://collector.invalid",
  OTEL_EXPORTER_OTLP_METRICS_ENDPOINT: "https://collector.invalid/v1/metrics",
  OPENALEX_API_KEY: "fixture", SEMANTIC_SCHOLAR_API_KEY: "fixture",
  LLM_MODEL_ROUTES: JSON.stringify({ planner: [{ providerId: "google", model: "sample" }] }),
  GOOGLE_API_KEYS: "fixture,another", OPENAI_API_KEY: "fixture",
}

describe("external service preflight", () => {
  it("distinguishes intentional local fallbacks from an explicitly required service", () => {
    const result = checkIntegrations(local)
    expect(result.ok).toBe(true)
    expect(result.services.kms.status).toBe("fallback")
    expect(result.services.stripe.status).toBe("disabled")
    expect(result.services.layout.status).toBe("fallback")
    expect(checkIntegrations(local, ["stripe", "kms"]).ok).toBe(false)
    expect(checkIntegrations({}).ok).toBe(false)
  })

  it("reports configuration only and never contacts providers", () => {
    const fetch = vi.fn()
    vi.stubGlobal("fetch", fetch)
    try {
      const result = checkIntegrations(hosted, integrations)
      expect(result).toMatchObject({ ok: true, liveChecks: false })
      expect(Object.values(result.services).every(check => check.status === "configured")).toBe(true)
      expect(fetch).not.toHaveBeenCalled()
      expect(JSON.stringify(result)).not.toContain("fixture")
    } finally { vi.unstubAllGlobals() }
  })

  it.each([
    ["github", { AUTH_URL: "https://app.invalid/api/auth" }],
    ["google", { AUTH_PASSWORD: "legacy", AUTH_SINGLE_USER: "1" }],
    ["oidc", { OIDC_ISSUER: "http://sso.invalid" }],
    ["stripe", { STRIPE_TOPUP_USD_CENTS: "5.00" }],
    ["stripe", { STRIPE_APP_ORIGIN: "https://app.invalid/scholar" }],
    ["stripe", { SCHOLAR_HOSTED_MODE: "0" }],
    ["s3", { S3_ACCESS_KEY_ID: "id" }],
    ["s3", { S3_ENDPOINT: "", S3_REGION: "auto" }],
    ["kms", { KMS_PROVIDER: "vault", VAULT_ADDR: "https://vault.invalid", VAULT_TRANSIT_KEY: "demo" }],
    ["kms", { KMS_PROVIDER: "gcp", GCP_KMS_KEY_NAME: "invalid", GCP_KMS_ACCESS_TOKEN: "test-only" }],
    ["layout", { LAYOUT_PARSER_TIMEOUT_MS: "0" }],
    ["embedding", { EMBEDDING_API_URL: "https://user:pw@embed.invalid" }],
    ["rerank", { RERANK_API_URL: "", RERANK_API_KEY: "configured-without-url" }],
    ["rerank", { PROJECT_RERANK_PROVIDER: "cohere" }],
    ["rerank", { PROJECT_RERANK_PROVIDER: "bge-http", RERANK_API_URL: "", COHERE_API_KEY: "fixture" }],
    ["rerank", { PROJECT_RERANK_PROVIDER: "COHERE", COHERE_API_KEY: "fixture" }],
    ["models", { GOOGLE_API_KEYS: "  ,  " }],
    ["models", { LLM_MODEL_ROUTES: JSON.stringify({ plannerr: [{ providerId: "openai", model: "m" }] }) }],
    ["otlp", { OTEL_EXPORTER_OTLP_TRACES_ENDPOINT: "http://external.invalid/v1/traces" }],
  ] as const)("rejects incomplete or incompatible %s settings", (service, patch) => {
    const result = checkIntegrations({ ...hosted, ...patch })
    expect(result.ok).toBe(false)
    expect(result.services[service].status).toBe("invalid")
    expect(result.services[service].issues.length).toBeGreaterThan(0)
  })

  it("distinguishes callback configuration from permission to sell and validates priced routes before opening admission", () => {
    expect(checkIntegrations(hosted)).toMatchObject({
      ok: true, approvals: { hostedCharges: false, checkout: false, projectFileHosting: true },
    })
    const paid = { ...hosted, SCHOLAR_HOSTED_CHARGES_APPROVED: "1", SCHOLAR_CHECKOUT_APPROVED: "1" }
    expect(checkIntegrations(paid).services.models.issues).toContain("unapproved-price:LLM_MODEL_ROUTES")
    const allowed = { ...paid, LLM_MODEL_ROUTES: JSON.stringify({
      planner: [{ providerId: "google", model: "gemini-2.0-flash" }],
    }) }
    expect(checkIntegrations(allowed)).toMatchObject({
      ok: true, approvals: { hostedCharges: true, checkout: true, projectFileHosting: true },
    })
    expect(checkIntegrations({ ...allowed, PROJECT_FILE_HOSTING: "0" })).toMatchObject({
      ok: true, approvals: { projectFileHosting: false },
    })
    for (const setting of ["SCHOLAR_HOSTED_CHARGES_APPROVED", "SCHOLAR_CHECKOUT_APPROVED", "PROJECT_FILE_HOSTING"]) {
      expect(checkIntegrations({ ...local, [setting]: "1" }).ok).toBe(false)
      const invalid = checkIntegrations({ ...allowed, [setting]: "private-value" })
      expect(invalid.ok).toBe(false)
      expect(JSON.stringify(invalid)).not.toContain("private-value")
    }
  })

  it("does not count a disabled scholarly search or rotation-only keys as a full deployment", () => {
    expect(checkIntegrations({ ...hosted, SCHOLARLY_SEARCH: "0" }, ["scholarly"]).ok).toBe(false)
    expect(checkIntegrations({ ...hosted, OPENAI_API_KEY: "" }).ok).toBe(false)
    expect(checkIntegrations({ ...hosted, OPENAI_API_KEY: "", GEMINI_API_KEY: "primary" }).ok).toBe(true)
  })

  it("does not count a disabled OTLP SDK even when a collector URL exists", () => {
    const disabled = { ...hosted, OTEL_SDK_DISABLED: "true" }
    expect(checkIntegrations(disabled).services.otlp.status).toBe("disabled")
    expect(checkIntegrations(disabled, ["otlp"]).ok).toBe(false)
  })

  it("keeps values out of parse errors and the CLI, including bad flags and unknown provider names", () => {
    const child = (...args: string[]) => spawnSync(process.execPath, [
      "--import", "tsx", "scripts/check-integrations.ts", ...args,
    ], { encoding: "utf8", env: { ...hosted, NODE_ENV: "test", KMS_PROVIDER: "private-value", LLM_MODEL_ROUTES: "do-not-print" } })
    const invalid = child("--all")
    expect(invalid.status).toBe(1)
    expect(JSON.parse(invalid.stdout).ok).toBe(false)
    expect(invalid.stdout + invalid.stderr).not.toMatch(/private-value|do-not-print|fixture/)
    const unknown = child("--require=typo-private")
    expect(unknown.status).toBe(2)
    expect(unknown.stdout + unknown.stderr).not.toContain("typo-private")
  })
})
