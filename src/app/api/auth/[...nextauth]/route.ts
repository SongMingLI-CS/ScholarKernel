import { NextRequest } from "next/server"
import { handlers } from "@/auth"
import { jsonError, readBoundedText } from "@/lib/api-utils"
import { authMode } from "@/lib/auth/config"
import { MAX_CREDENTIAL_BYTES, normalizedEmail } from "@/lib/auth/validation"
import { enforceRateLimit } from "@/lib/rate-limit"

export const GET = handlers.GET

// NextAuth's server-side signIn calls Auth directly. Browser callbacks arrive here
// instead, so both entry points charge exactly one login attempt.
export async function POST(req: NextRequest) {
  const [action, provider] = new URL(req.url).pathname.split("/").filter(Boolean).slice(-2)
  if (action !== "callback" && action !== "signin") return handlers.POST(req)
  if (provider !== "credentials") {
    const limited = await enforceRateLimit(req, "login")
    return limited ?? handlers.POST(req)
  }
  const text = await readBoundedText(req, MAX_CREDENTIAL_BYTES)
  if (!text) return jsonError("Invalid request", 400)
  const type = req.headers.get("content-type") ?? ""
  let email: string | null = null
  try {
    const body = type.includes("application/json") ? JSON.parse(text) : Object.fromEntries(new URLSearchParams(text))
    if (authMode() === "multi") email = normalizedEmail(body?.email)
  } catch {
    return jsonError("Invalid request", 400)
  }
  const limited = await enforceRateLimit(req, "login", { email })
  if (limited) return limited
  return handlers.POST(new NextRequest(req.url, { method: "POST", headers: req.headers, body: text }))
}
