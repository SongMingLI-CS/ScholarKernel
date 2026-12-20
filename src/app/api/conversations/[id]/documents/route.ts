import { jsonError, jsonOk, parseJsonBody } from "@/lib/api-utils"
import { conversationOwnerWhere, resolveUserIdFromRequest } from "@/lib/auth-user"
import { parseMessageMetadata } from "@/lib/db-types"
import { z } from "zod"
import { withPersonalOrganization } from "@/lib/auth/tenant"

type RouteCtx = { params: Promise<{ id: string }> }

export async function POST(req: Request, ctx: RouteCtx) {
  const { id: conversationId } = await ctx.params
  try {
    const userId = await resolveUserIdFromRequest(req)
    if (!userId) return jsonError("Unauthorized", 401)
    const parsed = z.object({
      clientDraftId: z.string().regex(/^[a-zA-Z0-9_-]{1,160}$/).optional(),
      messageId: z.string().min(1).max(160).optional(),
      title: z.string().max(500).optional(), content: z.string().max(4_000_000).optional(),
    }).strict().safeParse(await parseJsonBody(req))
    if (!parsed.success) return jsonError("Invalid document", 400)
    const body = parsed.data

    return await withPersonalOrganization(userId, async tx => {
      const conversation = await tx.conversation.findFirst({
        where: { id: conversationId, ...conversationOwnerWhere(userId) },
        select: { id: true },
      })
      if (!conversation) return jsonError("Conversation not found", 404)

      const title = typeof body?.title === "string" ? body.title.trim() || "未命名文档" : "未命名文档"
      const content = typeof body?.content === "string" ? body.content : ""

      const { clientDraftId, messageId } = body
      if (clientDraftId || messageId) {
        await tx.$queryRaw`SELECT id FROM "Conversation" WHERE id = ${conversationId} FOR UPDATE`
      }
      const message = messageId && await tx.message.findFirst({
        where: { id: messageId, conversationId, role: "assistant" }, select: { id: true, metadata: true },
      })
      if (messageId && !message) return jsonError("Message not found", 404)
      const select = {
        id: true, conversationId: true, title: true, content: true,
        version: true, createdAt: true, updatedAt: true,
      } as const
      const existing = clientDraftId ? await tx.document.findUnique({
        where: { conversationId_clientDraftId: { conversationId, clientDraftId } }, select,
      }) : null
      if (existing && (existing.content !== content || existing.title !== title)) {
        return jsonOk({ code: "DRAFT_CONFLICT", error: "Draft already changed", version: existing.version }, { status: 409 })
      }
      const metadata = parseMessageMetadata(message ? message.metadata : null)
      if (metadata.canvas && metadata.canvas.documentId !== existing?.id) return jsonError("Message already linked", 409)
      const document = existing ?? await tx.document.create({
        data: { conversationId, title, content, ...(clientDraftId ? { clientDraftId } : {}) }, select,
      })
      if (message && !metadata.canvas) {
        await tx.message.update({ where: { id: message.id, conversationId }, data: {
          metadata: { ...metadata, canvas: { documentId: document.id, generatedVersion: document.version } },
        } })
      }
      return jsonOk(
        {
          ...document,
          createdAt: document.createdAt.toISOString(),
          updatedAt: document.updatedAt.toISOString(),
        },
        { status: existing ? 200 : 201 }
      )
    })
  } catch {
    return jsonError("Failed to create document", 500)
  }
}

export async function GET(req: Request, ctx: RouteCtx) {
  const userId = await resolveUserIdFromRequest(req)
  if (!userId) return jsonError("Unauthorized", 401)
  const { id: conversationId } = await ctx.params
  const cursor = new URL(req.url).searchParams.get("cursor")
  return withPersonalOrganization(userId, async tx => {
    const owner = await tx.conversation.findFirst({
      where: { id: conversationId, ...conversationOwnerWhere(userId) }, select: { id: true },
    })
    if (!owner) return jsonError("Conversation not found", 404)
    const rows = await tx.document.findMany({
      where: { conversationId, ...(cursor ? { id: { lt: cursor } } : {}) },
      select: { id: true, conversationId: true, version: true, title: true, updatedAt: true },
      orderBy: { id: "desc" }, take: 26,
    })
    const items = rows.slice(0, 25)
    return jsonOk({ items, nextCursor: rows.length > items.length ? items.at(-1)?.id : null })
  })
}
