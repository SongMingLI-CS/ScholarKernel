import { guardConversationRemoval } from "@/lib/conversation-jobs"
import { jsonError, jsonOk, parseJsonBody } from "@/lib/api-utils"
import { conversationOwnerWhere, resolveUserIdFromRequest } from "@/lib/auth-user"
import type { CreateMessageBody } from "@/lib/db-types"
import { withPersonalOrganization } from "@/lib/auth/tenant"
import { parseMessageMetadata } from "@/lib/db-types"
import { normalizeSources } from "@/lib/source-metadata"

type RouteCtx = { params: Promise<{ id: string }> }

export async function POST(req: Request, ctx: RouteCtx) {
  const { id: conversationId } = await ctx.params
  try {
    const userId = await resolveUserIdFromRequest(req)
    if (!userId) return jsonError("Unauthorized", 401)
    const body = await parseJsonBody<CreateMessageBody>(req)

    if (!body?.role || typeof body.content !== "string") {
      return jsonError("Invalid message body", 400)
    }

    const role = body.role
    if (role !== "user" && role !== "assistant" && role !== "system") {
      return jsonError("Invalid message role", 400)
    }
    return await withPersonalOrganization(userId, async tx => {
      const conversation = await tx.conversation.findFirst({
        where: { id: conversationId, ...conversationOwnerWhere(userId) },
        select: { id: true },
      })
      if (!conversation) return jsonError("Conversation not found", 404)

      const messageId = body.id?.trim() || undefined
      // body.metadata 是客户端输入，原来只判了 typeof 就原样落库：
      // `sources[].url = "javascript:..."` 会被存进 message.metadata，
      // 前端 SourcesFoldout 直接拿它当 `<a href>`。写库前按协议白名单清洗，
      // 与读库路径（parseMessageMetadata）共用同一实现。
      const sources = normalizeSources(
        body.metadata && typeof body.metadata === "object" && !Array.isArray(body.metadata)
          ? (body.metadata as { sources?: unknown }).sources
          : undefined
      )
      let metadata: ReturnType<typeof parseMessageMetadata> | undefined = sources.length ? { sources } : undefined

      // 归属校验只覆盖了 conversationId，管不到 messageId。
      // 而下面 upsert 的 `where: { id: messageId }` 只按主键定位 —— 不校验的话，
      // 攻击者拿任意一个自己拥有的会话，把别人的 message id 传进来，
      // update 分支就会改写那条消息的 role/content（跨租户越权写）。
      if (messageId) {
        const existing = await tx.message.findUnique({
          where: { id: messageId },
          select: { conversationId: true, metadata: true },
        })
        const canvas = parseMessageMetadata(existing?.metadata).canvas
        if (canvas) metadata = { ...metadata, canvas }
        if (existing && existing.conversationId !== conversationId) {
          return jsonError("Message id already in use", 409)
        }
      }

      const [message] = await Promise.all([
        messageId
          ? tx.message.upsert({
              where: { id: messageId, conversationId },
              create: {
                id: messageId,
                conversationId,
                role,
                content: body.content,
                ...(metadata ? { metadata } : {}),
              },
              update: {
                content: body.content,
                role,
                metadata: metadata ?? {},
              },
            })
          : tx.message.create({
              data: {
                conversationId,
                role,
                content: body.content,
                ...(metadata ? { metadata } : {}),
              },
            }),
        tx.conversation.update({
          where: { id: conversationId },
          data: { updatedAt: new Date() },
        }),
      ])

      return jsonOk(message, { status: 201 })
    })
  } catch (e) {
    // A concurrent insert can claim the id between our initial check and the scoped upsert.
    if (e instanceof Error && "code" in e && e.code === "P2002") return jsonError("Message id already in use", 409)
    console.error("[POST /api/conversations/[id]/messages] write failed")
    return jsonError("Failed to append message", 500)
  }
}

export async function DELETE(req: Request, ctx: RouteCtx) {
  const { id: conversationId } = await ctx.params

  try {
    const userId = await resolveUserIdFromRequest(req)
    if (!userId) return jsonError("Unauthorized", 401)
    return await withPersonalOrganization(userId, async tx => {
      const blocked = await guardConversationRemoval(tx, userId, conversationId)
      if (blocked) return blocked
      await Promise.all([
        tx.message.deleteMany({ where: { conversationId } }),
        tx.conversation.update({
          where: { id: conversationId },
          data: { updatedAt: new Date() },
        }),
      ])

      return new Response(null, { status: 204 })
    })
  } catch (e) {
    console.error("[DELETE /api/conversations/[id]/messages]", e)
    return jsonError("Failed to clear messages", 500)
  }
}
