import { conversationOwnerWhere } from "@/lib/auth-user"
import { prisma } from "@/lib/prisma"

export async function findOwnedConversation(userId: string, conversationId: string) {
  if (!userId || !conversationId.trim()) return null
  return prisma.conversation.findFirst({
    where: { id: conversationId, ...conversationOwnerWhere(userId) },
    select: { id: true },
  })
}
