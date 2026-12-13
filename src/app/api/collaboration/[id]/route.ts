import { encode } from "next-auth/jwt"
import { jsonError, jsonOk, parseJsonBody } from "@/lib/api-utils"
import { resolveUserIdFromRequest } from "@/lib/auth-user"
import { isAuthEnabled } from "@/lib/session-auth"
import { canEditDocument, ticketSecret } from "@/lib/collaboration/access"
import { prisma } from "@/lib/prisma"
import { audit } from "@/lib/auth/audit"

type Context = { params: Promise<{ id: string }> }

export async function GET(req: Request, ctx: Context) {
  const userId = await resolveUserIdFromRequest(req)
  if (!userId || !isAuthEnabled()) return jsonError("Unauthorized", 401)
  const { id } = await ctx.params
  if (!await canEditDocument(userId, id)) return jsonError("Not found", 404)
  const history = await prisma.documentRevision.findMany({
    where: { documentId: id }, orderBy: { version: "desc" }, take: 25,
    select: { content: true, version: true, actorId: true, createdAt: true },
  })
  const token = await encode({ secret: ticketSecret(), salt: "canvas-ticket", token: { sub: userId, documentId: id }, maxAge: 90 })
  return jsonOk({ token, history }, { headers: { "Cache-Control": "private, no-store" } })
}

export async function POST(req: Request, ctx: Context) {
  const userId = await resolveUserIdFromRequest(req)
  if (!userId || !isAuthEnabled()) return jsonError("Unauthorized", 401)
  const { id } = await ctx.params
  const doc = await prisma.document.findFirst({ where: { id, conversation: { userId } }, select: { organizationId: true } })
  if (!doc) return jsonError("Not found", 404)
  const body = await parseJsonBody<{ email: string; revoke?: boolean }>(req)
  if (typeof body?.email !== "string" || !body.email.trim()) return jsonError("Email required", 400)
  const editor = await prisma.user.findUnique({ where: { email: body.email.trim().toLowerCase() }, select: { id: true } })
  if (editor && editor.id !== userId) {
    await prisma.$transaction(async tx => {
      const data = { documentId: id, userId: editor.id }
      if (body.revoke) await tx.documentEditor.deleteMany({ where: data })
      else await tx.documentEditor.createMany({ data: [data], skipDuplicates: true })
      await audit(tx, { orgId: doc.organizationId ?? userId, actorId: userId, action: body.revoke ? "unshare" : "share",
        resourceType: "Document", resourceId: id, metadata: { editor: editor.id } }, req)
    })
  }
  return jsonOk({ ok: true }, { status: 202 })
}
