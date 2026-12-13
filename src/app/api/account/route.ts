import { signOut } from "@/auth"
import { jsonError, jsonOk } from "@/lib/api-utils"
import { resolveUserIdFromRequest } from "@/lib/auth-user"
import { authMode } from "@/lib/auth/config"
import { eraseAccount } from "@/lib/auth/privacy"

export async function DELETE(req: Request) {
  const userId = await resolveUserIdFromRequest(req)
  if (!userId || authMode() !== "multi") return jsonError("Unauthorized", 401)
  if (req.headers.get("x-confirm-erasure") !== "delete") return jsonError("Confirmation required", 400)
  try {
    const pending = await eraseAccount(userId, req)
    await signOut({ redirect: false })
    return pending ? jsonOk({ cleanupPending: true }, { status: 202 }) : new Response(null, { status: 204 })
  } catch (error) {
    if (error instanceof Error && error.message === "AccountInUse") {
      return jsonError("Complete active jobs and transfer owned organizations before deletion", 409)
    }
    console.error("[privacy] Account erasure failed")
    return jsonError("Account erasure failed", 503)
  }
}
