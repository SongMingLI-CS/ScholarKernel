import type { Prisma } from "../../generated/prisma/client"
import { conversationOwnerWhere } from "@/lib/auth-user"
import { jsonError, jsonOk } from "@/lib/api-utils"

export function jobConversation(userId: string, id: string): Prisma.AgentJobWhereInput {
  // Also guard JSON-only jobs from older writers, even if their target message is unusable.
  return {
    userId, executionDeadline: { not: null },
    OR: [
      { conversationId: id },
      { conversationId: null, runConfig: { path: ["conversationId"], equals: id } },
    ],
  }
}

// Submission and resume take the billing lock first. Deletion never takes a billing lock.
export async function lockConversation(tx: Prisma.TransactionClient, userId: string, id: string) {
  const where = { id, ...conversationOwnerWhere(userId) }
  const row = await tx.conversation.findFirst({ where, select: { id: true } })
  if (!row) return null
  const locked = await tx.$queryRaw<{ id: string }[]>`SELECT id FROM "Conversation" WHERE id = ${id} FOR UPDATE`
  if (!locked.length) return null
  return row
}

export async function guardConversationRemoval(tx: Prisma.TransactionClient, userId: string, id: string) {
  if (!await lockConversation(tx, userId, id)) return jsonError("Conversation not found", 404)
  const count = await tx.agentJob.count({
    where: { ...jobConversation(userId, id), status: { in: ["pending", "running", "waiting_approval"] } },
  })
  return count ? jsonOk({ code: "ACTIVE_CONVERSATION_JOBS", error: "ACTIVE_CONVERSATION_JOBS", count }, { status: 409 }) : null
}
