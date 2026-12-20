import { encode } from "next-auth/jwt"
import { jsonError, jsonOk, parseJsonBody } from "@/lib/api-utils"
import { resolveUserIdFromRequest } from "@/lib/auth-user"
import { isAuthEnabled } from "@/lib/session-auth"
import { DocumentAccessDenied, ticketSecret, withDocumentAccess } from "@/lib/collaboration/access"
import { prisma } from "@/lib/prisma"
import { withPersonalOrganization } from "@/lib/auth/tenant"
import { audit } from "@/lib/auth/audit"

type Context = { params: Promise<{ id: string }> }

export async function GET(req: Request, ctx: Context) {
  const userId = await resolveUserIdFromRequest(req)
  if (!userId || !isAuthEnabled()) return jsonError("Unauthorized", 401)
  const { id } = await ctx.params
  const params = new URL(req.url).searchParams
  const view = params.get("view") ?? "legacy"
  const version = Number(params.get("version"))
  const before = Number(params.get("before"))
  if (!["ticket", "history", "revision", "legacy"].includes(view) ||
    (view === "revision" && (!Number.isSafeInteger(version) || version < 1)) ||
    (params.has("before") && (!Number.isSafeInteger(before) || before < 1))) return jsonError("Invalid version", 400)
  const data = await withDocumentAccess(userId, id, async tx => {
    const doc = await tx.document.findUnique({ where: { id }, select: { version: true } })
    if (!doc) return null
    if (view === "ticket") return doc
    if (view === "revision") {
      const revision = await tx.documentRevision.findUnique({
        where: { documentId_version: { documentId: id, version } },
        select: { version: true, content: true, createdAt: true },
      })
      return revision ? { ...doc, revision } : null
    }
    const history = await tx.documentRevision.findMany({
      where: { documentId: id, ...(before ? { version: { lt: before } } : {}) },
      orderBy: { version: "desc" }, take: 26,
      select: { version: true, createdAt: true, ...(view === "legacy" ? { content: true, actorId: true } : {}) },
    })
    return { ...doc, history: history.slice(0, 25), next: history.length > 25 ? history[24]?.version : null }
  }).catch(error => {
    if (error instanceof DocumentAccessDenied) return null
    throw error
  })
  if (!data) return jsonError("Not found", 404)
  const token = view === "ticket" || view === "legacy"
    ? await encode({ secret: ticketSecret(), salt: "canvas-ticket", token: { sub: userId, documentId: id }, maxAge: 90 })
    : undefined
  return jsonOk({ ...data, token }, { headers: { "Cache-Control": "private, no-store" } })
}

export async function POST(req: Request, ctx: Context) {
  const userId = await resolveUserIdFromRequest(req)
  if (!userId || !isAuthEnabled()) return jsonError("Unauthorized", 401)
  const { id } = await ctx.params
  const doc = await withPersonalOrganization(userId, tx => tx.document.findFirst({ where: { id, conversation: { userId } }, select: { organizationId: true } }))
  if (!doc) return jsonError("Not found", 404)
  const body = await parseJsonBody<{ email: string; revoke?: boolean }>(req)
  if (typeof body?.email !== "string" || !body.email.trim()) return jsonError("Email required", 400)
  const editor = await prisma.user.findUnique({ where: { email: body.email.trim().toLowerCase() }, select: { id: true } })
  if (editor && editor.id !== userId) {
    await withPersonalOrganization(userId, async tx => {
      const data = { documentId: id, userId: editor.id }
      if (body.revoke) await tx.documentEditor.deleteMany({ where: data })
      else await tx.documentEditor.createMany({ data: [data], skipDuplicates: true })
      await audit(tx, { orgId: doc.organizationId ?? userId, actorId: userId, action: body.revoke ? "unshare" : "share",
        resourceType: "Document", resourceId: id, metadata: { editor: editor.id } }, req)
    })
  }
  return jsonOk({ ok: true }, { status: 202 })
}
