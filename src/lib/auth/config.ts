type AuthEnv = Record<string, string | undefined>
export type LoginProvider = "github" | "google" | "oidc"

export function loginProviders(env: AuthEnv = process.env): LoginProvider[] {
  if (env.AUTH_PASSWORD?.trim() && env.AUTH_SINGLE_USER !== "0") return []
  const enabled: LoginProvider[] = []
  if (env.GITHUB_ID?.trim() && env.GITHUB_SECRET?.trim()) enabled.push("github")
  if (env.GOOGLE_ID?.trim() && env.GOOGLE_SECRET?.trim()) enabled.push("google")
  if (env.OIDC_ISSUER?.trim() && env.OIDC_CLIENT_ID?.trim() && env.OIDC_CLIENT_SECRET?.trim()) enabled.push("oidc")
  return enabled
}

/** Shared by the Edge middleware and Node handlers. Only an explicit switch overrides AUTH_PASSWORD. */
export function authMode(env: AuthEnv = process.env) {
  if (env.AUTH_PASSWORD?.trim() && env.AUTH_SINGLE_USER !== "0") return "single"
  if (env.AUTH_SINGLE_USER === "0" || env.SCHOLAR_HOSTED_MODE === "1" || loginProviders(env).length) return "multi"
  return "open"
}
