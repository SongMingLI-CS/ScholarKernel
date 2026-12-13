import { jsonError, jsonOk, parseJsonBody } from "@/lib/api-utils"
import { authMode } from "@/lib/auth/config"
import { registerPasswordUser } from "@/lib/auth/credentials"
import { MAX_CREDENTIAL_BYTES, normalizedEmail, strongPassword } from "@/lib/auth/validation"
import { enforceRateLimit } from "@/lib/rate-limit"

export async function POST(req: Request) {
  if (authMode() !== "multi") return jsonError("Registration unavailable", 404)
  const body = await parseJsonBody<{ email?: unknown; password?: unknown }>(req, MAX_CREDENTIAL_BYTES)
  const email = normalizedEmail(body?.email)
  const limited = await enforceRateLimit(req, "register", { email })
  if (limited) return limited
  if (!email || !strongPassword(body?.password)) return jsonError("Invalid email or password policy", 400)
  try {
    await registerPasswordUser(email, body.password)
    return jsonOk({ ok: true }, { status: 202 })
  } catch {
    console.error("[auth] signup transaction failed")
    return jsonError("Registration unavailable", 503)
  }
}
