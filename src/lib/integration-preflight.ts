import { telemetryConfig } from "./ops/telemetry-config"
import { withAppPath } from "./app-path"
import { authMode } from "./auth/config"
import { approvedModelRoute } from "./billing/token-pricing"
import { modelRoutes } from "./llm/route-config"

export const integrations = [
  "github", "google", "oidc", "stripe", "s3", "kms", "layout", "embedding", "rerank", "scholarly", "models", "otlp", "metrics",
] as const
export type Integration = typeof integrations[number]
type Env = Record<string, string | undefined>
type Status = "disabled" | "fallback" | "configured" | "invalid"
type Check = { status: Status; issues: string[]; required: boolean }

// Release configuration check, not a connectivity check. Only constant names or
// fixed diagnostics may be returned: neither endpoint paths nor key values are safe to log.
export function checkIntegrations(env: Env, required: readonly Integration[] = []) {
  const value = (name: string) => env[name]?.trim() || ""
  const any = (...keys: string[]) => keys.some(key => value(key))
  const services = {} as Record<Integration, Check>
  const approvals = {
    hostedCharges: env.SCHOLAR_HOSTED_CHARGES_APPROVED === "1",
    checkout: env.SCHOLAR_CHECKOUT_APPROVED === "1",
    projectFileHosting: env.PROJECT_FILE_HOSTING !== "0",
  }
  function validateSwitch(name: string, reject: (reason: string) => void) {
    if (env[name] && !["0", "1"].includes(env[name])) reject("invalid:" + name)
  }

  function check(name: Integration, enabled: boolean, keys: string[], idle: Status = "disabled") {
    const must = required.includes(name)
    const issues: string[] = []
    const service: Check = { status: enabled ? "configured" : idle, issues, required: must }
    services[name] = service
    const reject = (reason: string) => {
      service.status = "invalid"
      if (!issues.includes(reason)) issues.push(reason)
    }
    if (enabled || must) for (const key of keys) if (!value(key)) reject("missing:" + key)
    if (!enabled && must) reject("required-service-not-enabled")
    return reject
  }

  function endpoint(name: string, reject: (reason: string) => void) {
    if (!value(name)) return
    try {
      const u = new URL(value(name))
      if (u.protocol === "https:" && !u.username && !u.password && !u.hash) return u
    } catch { /* report only the variable name */ }
    reject("invalid-url:" + name)
  }

  const login = {
    github: ["GITHUB_ID", "GITHUB_SECRET"],
    google: ["GOOGLE_ID", "GOOGLE_SECRET"],
    oidc: ["OIDC_ISSUER", "OIDC_CLIENT_ID", "OIDC_CLIENT_SECRET"],
  }
  for (const name of ["github", "google", "oidc"] as const) {
    const keys = login[name]
    const reject = check(name, any(...keys), [...keys, "AUTH_SECRET", "AUTH_URL"])
    if (!any(...keys)) continue
    if (authMode(env) === "single") reject("single-user-mode-disables-oauth")
    const auth = endpoint("AUTH_URL", reject)
    const path = withAppPath("/api/auth", value("NEXT_PUBLIC_BASE_PATH"))
    if (auth && (auth.pathname.replace(/\/$/, "") !== path || auth.search)) reject("callback-base-mismatch:AUTH_URL")
    if (name === "oidc" && endpoint("OIDC_ISSUER", reject)?.search) reject("invalid-issuer:OIDC_ISSUER")
  }

  const stripeKeys = ["STRIPE_SECRET_KEY", "STRIPE_WEBHOOK_SECRET", "STRIPE_TOPUP_PRICE_ID", "STRIPE_TOPUP_USD_CENTS", "STRIPE_APP_ORIGIN"]
  const hasStripe = approvals.checkout || any(...stripeKeys)
  const stripe = check("stripe", hasStripe, stripeKeys)
  validateSwitch("SCHOLAR_CHECKOUT_APPROVED", stripe)
  if (hasStripe) {
    if (env.SCHOLAR_HOSTED_MODE !== "1") stripe("requires:SCHOLAR_HOSTED_MODE=1")
    const origin = endpoint("STRIPE_APP_ORIGIN", stripe)
    if (origin && (origin.pathname !== "/" || origin.search)) stripe("invalid-origin:STRIPE_APP_ORIGIN")
    if (value("STRIPE_TOPUP_PRICE_ID") && !/^price_\w+$/.test(value("STRIPE_TOPUP_PRICE_ID"))) stripe("invalid:STRIPE_TOPUP_PRICE_ID")
    if (value("STRIPE_TOPUP_USD_CENTS") && !/^[1-9]\d{0,7}$/.test(value("STRIPE_TOPUP_USD_CENTS"))) stripe("invalid:STRIPE_TOPUP_USD_CENTS")
  }

  const credentials = ["S3_ACCESS_KEY_ID", "S3_SECRET_ACCESS_KEY"]
  const storage = check("s3", env.PROJECT_FILE_HOSTING === "1" || any("S3_BUCKET", "S3_ENDPOINT", ...credentials), ["S3_BUCKET"])
  validateSwitch("PROJECT_FILE_HOSTING", storage)
  endpoint("S3_ENDPOINT", storage)
  if (any(...credentials) && !credentials.every(key => value(key))) storage("incomplete:S3_ACCESS_KEY_ID+S3_SECRET_ACCESS_KEY")
  if (value("S3_BUCKET") && !value("S3_ENDPOINT") && (!value("S3_REGION") || value("S3_REGION") === "auto")) {
    storage("aws-region-required:S3_REGION")
  }

  const kms = value("KMS_PROVIDER") || "local"
  const kmsKeys: Record<string, string[]> = {
    aws: ["AWS_KMS_KEY_ID", "AWS_REGION"], gcp: ["GCP_KMS_KEY_NAME", "GCP_KMS_ACCESS_TOKEN"],
    vault: ["VAULT_ADDR", "VAULT_TRANSIT_KEY", "VAULT_TOKEN"], local: [],
  }
  const known = Object.hasOwn(kmsKeys, kms)
  const key = check("kms", kms !== "local", known ? kmsKeys[kms] : [], "fallback")
  if (!known) key("invalid:KMS_PROVIDER")
  if (!(env.ENCRYPTION_SECRET ?? env.DATABASE_ENCRYPTION_KEY)?.trim()) key("missing:ENCRYPTION_SECRET")
  if (kms === "vault") {
    endpoint("VAULT_ADDR", key)
    const transit = value("VAULT_TRANSIT_KEY")
    if (transit && (!/^[\w.-]+$/.test(transit) || transit === "." || transit === "..")) key("invalid:VAULT_TRANSIT_KEY")
  }
  if (kms === "gcp" && value("GCP_KMS_KEY_NAME") &&
      !/^projects\/[\w.-]+\/locations\/[\w-]+\/keyRings\/[\w-]+\/cryptoKeys\/[\w-]+$/.test(value("GCP_KMS_KEY_NAME"))) {
    key("invalid:GCP_KMS_KEY_NAME")
  }

  const optionalHttp = [
    ["layout", "LAYOUT_PARSER_URL", "LAYOUT_PARSER_API_KEY", "LAYOUT_PARSER_TIMEOUT_MS"],
    ["embedding", "EMBEDDING_API_URL", "EMBEDDING_API_KEY"],
    ["rerank", "RERANK_API_URL", "RERANK_API_KEY", "RERANK_TIMEOUT_MS"],
  ] as const
  for (const [service, url, secret, timeout] of optionalHttp) {
    const project = value("PROJECT_RERANK_PROVIDER") || "lexical"
    const cohereOnly = service === "rerank" && !!value("COHERE_API_KEY") && !any(url, secret)
    const reject = check(service, cohereOnly || any(url, secret), cohereOnly ? [] : [url], "fallback")
    endpoint(url, reject)
    if (service === "rerank") {
      if (!["lexical", "bge-http", "cohere"].includes(project)) reject("invalid:PROJECT_RERANK_PROVIDER")
      if (project === "cohere" && !value("COHERE_API_KEY")) reject("missing:COHERE_API_KEY")
      if (project === "bge-http" && !value(url)) reject("missing:" + url)
    }
    if (timeout && value(timeout) && (!/^[1-9]\d*$/.test(value(timeout)) || Number(value(timeout)) > 2147483647)) {
      reject("invalid-timeout:" + timeout)
    }
  }

  // Anonymous public search can still work. A full release profile requires
  // both configured quotas, without treating missing API keys as an outage.
  const quotas = ["OPENALEX_API_KEY", "SEMANTIC_SCHOLAR_API_KEY"]
  const search = env.SCHOLARLY_SEARCH !== "0"
  const scholarly = check("scholarly", search && quotas.every(key => value(key)), quotas, search ? "fallback" : "disabled")
  if (any("SCHOLARLY_SEARCH") && !["0", "1"].includes(env.SCHOLARLY_SEARCH!)) scholarly("invalid:SCHOLARLY_SEARCH")

  const providers = ["OPENAI", "ANTHROPIC", "GOOGLE", "DEEPSEEK"]
  const hasKey = (prefix: string) => any(prefix + "_API_KEY") || (prefix === "GOOGLE" && any("GEMINI_API_KEY"))
  const primary = providers.some(hasKey)
  const configured = approvals.hostedCharges || primary || providers.some(prefix => any(prefix + "_API_KEYS")) || !!env.LLM_MODEL_ROUTES
  const models = check("models", configured, [], "fallback")
  validateSwitch("SCHOLAR_HOSTED_CHARGES_APPROVED", models)
  if (approvals.hostedCharges && env.SCHOLAR_HOSTED_MODE !== "1") models("requires:SCHOLAR_HOSTED_MODE=1")
  if (!primary && (configured || env.SCHOLAR_HOSTED_MODE === "1")) models("missing:primary-model-key")
  if (env.LLM_MODEL_ROUTES) {
    try {
      const policy = modelRoutes.parse(JSON.parse(env.LLM_MODEL_ROUTES))
      for (const [role, targets] of Object.entries(policy)) {
        if (!["planner", "query_rewrite", "reasoning", "peer_review", "direct_chat", "citation_verify"].includes(role)) {
          models("unknown-role:LLM_MODEL_ROUTES")
        }
        for (const target of targets) {
          if (approvals.hostedCharges && !approvedModelRoute(target.providerId, target.model)) {
          models("unapproved-price:LLM_MODEL_ROUTES")
        }
        const prefix = target.providerId === "deepseek_openai_compat" ? "DEEPSEEK" : target.providerId.toUpperCase()
          if (!hasKey(prefix) && !value(prefix + "_API_KEYS").split(",").some(token => token.trim())) models("missing:" + prefix + "_API_KEY(S)")
        }
      }
    } catch { models("invalid:LLM_MODEL_ROUTES") }
  }

  const telemetry = telemetryConfig(env)
  const otlp = check("otlp", Boolean(telemetry.traces), [])
  const metrics = check("metrics", Boolean(telemetry.metrics), [], "disabled")
  for (const { signal, issue } of telemetry.issues) (signal === "metrics" ? metrics : otlp)(issue)

  return { ok: Object.values(services).every(item => item.status !== "invalid"), liveChecks: false, approvals, services }
}
