import { auth } from "@/auth"
import { jsonError, jsonOk } from "@/lib/api-utils"
import { conversationOwnerWhere, resolveUserIdFromRequest } from "@/lib/auth-user"
import { withPersonalOrganization } from "@/lib/auth/tenant"
import { isAuthEnabled } from "@/lib/session-auth"

function parseLimit(raw: string | null, fallback = 50, max = 100) {
  const n = raw ? Number.parseInt(raw, 10) : fallback
  if (!Number.isFinite(n) || n < 1) return fallback
  return Math.min(max, Math.floor(n))
}

export async function GET(req: Request) {
  const userId = await resolveUserIdFromRequest(req)
  if (!userId) return jsonError("Unauthorized", 401)
  try {
    const url = new URL(req.url)
    const paginate = url.searchParams.has("limit") || url.searchParams.has("cursor")
    const limit = parseLimit(url.searchParams.get("limit"))
    const cursor = url.searchParams.get("cursor")?.trim() || undefined

    const conversations = await withPersonalOrganization(userId, tx => tx.conversation.findMany({
      where: conversationOwnerWhere(userId),
      orderBy: [{ isPinned: "desc" }, { updatedAt: "desc" }],
      ...(paginate ? { take: limit + 1 } : {}),
      ...(paginate && cursor ? { cursor: { id: cursor }, skip: 1 } : {}),
      select: {
        id: true,
        title: true,
        isPinned: true,
        createdAt: true,
        updatedAt: true,
      },
    }))

    if (!paginate) {
      return jsonOk(conversations)
    }

    const hasMore = conversations.length > limit
    const items = hasMore ? conversations.slice(0, limit) : conversations
    return jsonOk({
      items,
      nextCursor: hasMore ? (items[items.length - 1]?.id ?? null) : null,
      hasMore,
    })
  } catch (e) {
    console.error("[GET /api/conversations]", e)
    return jsonError("Failed to list conversations", 500)
  }
}

export async function POST(req: Request) {
  const userId = await resolveUserIdFromRequest(req)
  if (!userId) return jsonError("Unauthorized", 401)
  try {
    const session = isAuthEnabled() ? await auth() : null
    return await withPersonalOrganization(userId, async tx => {
      const existingUser = await tx.user.findUnique({ where: { id: userId } })
      if (!existingUser) {
        await tx.user.upsert({
          where: { id: userId },
          update: {},
          create: {
            id: userId,
            email: session?.user?.email || `${userId}@placeholder.com`,
            name: session?.user?.name || "Academic User",
          },
        })
      }

      const conversation = await tx.conversation.create({
        data: { title: "新对话", userId },
        select: {
          id: true,
          title: true,
          isPinned: true,
          createdAt: true,
          updatedAt: true,
        },
      })
      return jsonOk(conversation, { status: 201 })
    })
  } catch (e) {
    console.error("[POST /api/conversations]", e)
    return jsonError("Failed to create conversation", 500)
  }
}
