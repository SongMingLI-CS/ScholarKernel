import { AuthError } from "next-auth"
import { signIn } from "@/auth"
import { jsonError, jsonOk, parseJsonBody } from "@/lib/api-utils"
import { authMode } from "@/lib/auth/config"
import { MAX_CREDENTIAL_BYTES, normalizedEmail } from "@/lib/auth/validation"
import { enforceRateLimit } from "@/lib/rate-limit"
import { isAuthEnabled } from "@/lib/session-auth"

export async function POST(req: Request) {
  if (!isAuthEnabled()) return jsonError("Auth is not enabled", 503)
  const body = await parseJsonBody<{ email?: unknown; password?: unknown }>(req, MAX_CREDENTIAL_BYTES)
  const multi = authMode() === "multi"
  const email = multi ? normalizedEmail(body?.email) : null
  const limited = await enforceRateLimit(req, "login", { email })
  if (limited) return limited
  const password = typeof body?.password === "string" ? body.password : ""
  if (!password.trim() || (multi && !email)) return jsonError("Invalid credentials", 400)
  try {
    await signIn("credentials", { ...(email ? { email } : {}), password, redirect: false })
    return jsonOk({ ok: true, authEnabled: true })
  } catch (e) {
    if (e instanceof AuthError && e.type === "CredentialsSignin") return jsonError("Invalid credentials", 401)
    console.error("[auth] login failed")
    return jsonError("Login failed", 500)
  }
}
