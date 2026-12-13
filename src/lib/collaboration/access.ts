import { prisma } from "@/lib/prisma"
import { can } from "@/lib/auth/rbac"

export async function canEditDocument(userId: string, id: string) {
  const doc = await prisma.document.findUnique({
    where: { id },
    select: {
      conversation: { select: { userId: true } },
      editors: { where: { userId }, select: { userId: true } },
      organization: { select: { personalUserId: true, members: { where: { userId }, select: { role: true } } } },
    },
  })
  if (!doc) return false
  if (doc.conversation.userId === userId || doc.editors.length) return true
  const role = doc.organization?.members[0]?.role
  return !!role && !doc.organization?.personalUserId && can(role, "write")
}

export function ticketSecret() {
  const key = process.env.AUTH_SECRET || process.env.NEXTAUTH_SECRET || process.env.AUTH_SESSION_SECRET || process.env.ENCRYPTION_SECRET
  if (!key) throw new Error("Missing signing secret")
  return key
}
