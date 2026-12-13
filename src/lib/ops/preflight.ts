import { authMode } from "../auth/config"

type Environment = Record<string, string | undefined>

/** Offline release check. Return identifiers only, never URIs, credentials or untrusted input. */
export function checkDeployment(env: Environment) {
  const issues = new Set<string>()
  const read = (key: string) => env[key]?.trim() ?? ""
  const number = (name: string, min: number, max: number, required = false) => {
    const text = read(name)
    if (!text && !required) return
    if (!/^(0|[1-9]\d*)$/.test(text) || Number(text) < min || Number(text) > max) issues.add(name)
  }
  const roles = new Set<string>()
  const databases = new Set<string>()
  for (const name of ["DATABASE_URL", "WORKER_DATABASE_URL", "MIGRATION_DATABASE_URL"]) {
    try {
      const url = new URL(read(name))
      if (!["postgres:", "postgresql:"].includes(url.protocol) || !url.username || !url.hostname ||
          url.pathname.length <= 1 || url.searchParams.has("user")) throw new Error()
      roles.add(decodeURIComponent(url.username))
      databases.add(decodeURIComponent(url.pathname))
    } catch { issues.add(name) }
  }
  if (roles.size !== 3) issues.add("DATABASE_ROLES")
  if (databases.size !== 1) issues.add("DATABASE_NAMES")
  try {
    const redis = new URL(read("REDIS_URL"))
    if (!["redis:", "rediss:"].includes(redis.protocol) || !redis.hostname) throw new Error()
  } catch { issues.add("REDIS_URL") }

  if (authMode(env) === "open") issues.add("AUTH_MODE")
  if (read("AUTH_SECRET").length < 32) issues.add("AUTH_SECRET")
  if (read("ENCRYPTION_SECRET").length < 32 || read("ENCRYPTION_SECRET") === read("AUTH_SECRET")) {
    issues.add("ENCRYPTION_SECRET")
  }
  if (read("AUTH_SESSION_SECRET") && (read("AUTH_SESSION_SECRET").length < 32 ||
      read("AUTH_SESSION_SECRET") === read("ENCRYPTION_SECRET"))) issues.add("AUTH_SESSION_SECRET")
  if (authMode(env) === "single" && !read("AUTH_SESSION_SECRET")) issues.add("AUTH_SESSION_SECRET")
  if (env.AGENT_INLINE_EXECUTION === "1") issues.add("AGENT_INLINE_EXECUTION")
  const version = read("ENCRYPTION_KEY_VERSION") || "v1"
  const keyId = /^[A-Za-z0-9._-]{1,64}$/
  if (!keyId.test(version)) issues.add("ENCRYPTION_KEY_VERSION")
  try {
    const old = JSON.parse(read("ENCRYPTION_PREVIOUS_KEYS") || "{}")
    if (!old || Array.isArray(old) || typeof old !== "object" || Object.hasOwn(old, version) ||
        Object.entries(old).some(([id, key]) => !keyId.test(id) || typeof key !== "string" || !key.trim())) {
      issues.add("ENCRYPTION_PREVIOUS_KEYS")
    }
  } catch { issues.add("ENCRYPTION_PREVIOUS_KEYS") }

  const path = read("NEXT_PUBLIC_BASE_PATH")
  if (path && !/^(\/[A-Za-z0-9_-]+)+$/.test(path)) issues.add("NEXT_PUBLIC_BASE_PATH")
  number("TRUSTED_PROXY_HOPS", 0, 32, true)
  if (Number(read("TRUSTED_PROXY_HOPS")) > 0 && env.SK_PROXY_REWRITES_FORWARDED !== "1") {
    issues.add("SK_PROXY_REWRITES_FORWARDED")
  }
  for (const scope of ["PROXY", "AGENT", "PARSE", "CHECKOUT", "REGISTER", "LOGIN"]) {
    number(scope + "_RATE_LIMIT_PER_MIN", 1, 10_000)
  }
  number("AGENT_WORKER_CONCURRENCY", 1, 128)
  number("SK_MAX_QUEUE_AGE_SECONDS", 1, 86400)
  number("DATABASE_POOL_MAX", 1, 1000)
  number("DATABASE_POOL_IDLE_MS", 1, 2_147_483_647)
  number("DATABASE_POOL_TIMEOUT_MS", 1, 2_147_483_647)
  return [...issues]
}
