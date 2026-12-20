import { z } from "zod"
import { jsonError, jsonOk, parseJsonBody } from "@/lib/api-utils"
import { conversationOwnerWhere, resolveUserIdFromRequest } from "@/lib/auth-user"
import { readRevisionReview } from "@/lib/collaboration/revision-health"
import { withPersonalOrganization } from "@/lib/auth/tenant"

type RouteCtx = { params: Promise<{ id: string; docId: string }> }
const patch = z.object({
  baseVersion: z.number().int().positive().max(2147483646).optional(),
  title: z.string().max(500).optional(),
  content: z.string().max(4_000_000).optional(),
}).strict().refine(input => input.title !== undefined || input.content !== undefined)

const select = {
  id: true, conversationId: true, title: true, content: true,
  version: true, createdAt: true, updatedAt: true,
} as const

async function access(req: Request, ctx: RouteCtx, write: boolean) {
  const { id: conversationId, docId } = await ctx.params
  try {
    const userId = await resolveUserIdFromRequest(req)
    if (!userId) return jsonError("Unauthorized", 401)
    const parsed = write ? patch.safeParse(await parseJsonBody(req)) : undefined
    if (parsed && !parsed.success) return jsonError("Invalid patch body", 400)
    const changes = parsed?.data
    return await withPersonalOrganization(userId, async tx => {
      const owner = await tx.conversation.findFirst({
        where: { id: conversationId, ...conversationOwnerWhere(userId) }, select: { id: true },
      })
      if (!owner) return jsonError("Document not found", 404)
      const where = { id: docId, conversationId }
      const headers = { "Cache-Control": "private, no-store" }
      if (!write && new URL(req.url).searchParams.get("review") === "1") {
        const review = await readRevisionReview(tx, conversationId, docId)
        return review ? jsonOk(review, { headers }) : jsonError("Document not found", 404)
      }
      if (write) {
        await tx.$queryRaw`SELECT id FROM "Document" WHERE id = ${docId} AND "conversationId" = ${conversationId} FOR UPDATE`
      }
      const doc = await tx.document.findFirst({ where, select })
      if (!doc) return jsonError("Document not found", 404)
      if (!changes) return jsonOk(doc, { headers })
      const conflict = (code: string, status = 409) =>
        jsonOk({ code, error: code, version: doc.version }, { status, headers })
      if (changes.baseVersion === undefined) return conflict("VERSION_REQUIRED", 428)
      const review = await readRevisionReview(tx, conversationId, docId)
      if (!review) return jsonError("Document not found", 404)
      if (review.mode !== "plain") {
        return conflict(review.mode === "collaborative" ? "COLLAB_REQUIRED" : "REVISION_REVIEW_REQUIRED")
      }
      if (doc.version !== changes.baseVersion) return conflict("VERSION_CONFLICT")
      const title = changes.title === undefined ? doc.title : changes.title.trim() || "未命名文档"
      const content = changes.content ?? doc.content
      if (title === doc.title && content === doc.content) return jsonOk(doc, { headers })
      const saved = await tx.document.update({
        where: { ...where, version: doc.version }, data: { title, content, version: doc.version + 1 }, select,
      })
      if (review.revisionVersion !== null) {
        // Continue an existing plain history in the same transaction. Otherwise
        // its first collaborative session would see a gap after an ordinary edit.
        await tx.documentRevision.create({
          data: { documentId: docId, actorId: userId, version: saved.version, content },
        })
      }
      return jsonOk(saved, { headers })
    })
  } catch {
    return jsonError("Document unavailable", 500)
  }
}

export const GET = (req: Request, ctx: RouteCtx) => access(req, ctx, false)
export const PATCH = (req: Request, ctx: RouteCtx) => access(req, ctx, true)
