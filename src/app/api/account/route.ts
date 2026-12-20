import { signOut } from "@/auth"
import { jsonError, jsonOk } from "@/lib/api-utils"
import { resolveUserIdFromRequest } from "@/lib/auth-user"
import { authMode } from "@/lib/auth/config"
import { eraseAccount, PaymentReviewPending } from "@/lib/auth/privacy"

export async function DELETE(req: Request) {
  const userId = await resolveUserIdFromRequest(req)
  if (!userId || authMode() !== "multi") return jsonError("Unauthorized", 401)
  if (req.headers.get("x-confirm-erasure") !== "delete") return jsonError("Confirmation required", 400)
  try {
    const pending = await eraseAccount(userId, req)
    try {
      await signOut({ redirect: false })
    } catch {
      // Sessions were already removed in the committed account transaction.
      console.warn("[privacy] Account erased; local sign-out could not be completed")
      return jsonOk({ cleanupPending: pending > 0, signOutPending: true }, { status: 202 })
    }
    return pending ? jsonOk({ cleanupPending: true }, { status: 202 }) : new Response(null, { status: 204 })
  } catch (error) {
    if (error instanceof PaymentReviewPending) {
      return Response.json({
        code: "PaymentReviewPending", retryAt: error.retryAt.toISOString(),
        error: "Payment review pending. New checkouts paused. Retry deletion after review or at the indicated time.",
      }, { status: 409, headers: { "Cache-Control": "no-store" } })
    }
    if (error instanceof Error && error.message === "AccountInUse") {
      return Response.json({
        code: "AccountInUse", error: "Complete active jobs and transfer owned organizations before deletion",
      }, { status: 409 })
    }
    console.error("[privacy] Account erasure failed")
    return jsonError("Account erasure failed", 503)
  }
}
