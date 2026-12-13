import { prisma } from "@/lib/prisma"
import type { Prisma } from "../../../generated/prisma/client"

export class DocumentAccessDenied extends Error {
  constructor() { super("Forbidden") }
}

/** Grant one document, never the whole owner's organization, to an editor.
 * Recheck under the same transaction as the revision or update. */
export async function withDocumentAccess<T>(
  userId: string, id: string, run: (tx: Prisma.TransactionClient) => Promise<T>,
): Promise<T> {
  if (!userId || !id) throw new DocumentAccessDenied()
  return prisma.$transaction(async tx => {
    const [check] = await tx.$queryRaw<{ allowed: boolean }[]>`
      SELECT sk_can_edit_document(${id}, ${userId}) AS allowed
    `
    if (!check?.allowed) throw new DocumentAccessDenied()
    await tx.$queryRaw`SELECT set_config('app.current_actor_id', ${userId}, true),
                             set_config('app.current_document_id', ${id}, true)`
    return run(tx)
  })
}

/** One round trip for all distinct senders and recipients in this room. */
export async function documentEditors(id: string, actors: string[]) {
  if (!id || !actors.length) return []
  return prisma.$queryRaw<{ userId: string; version: number }[]>`
    SELECT "userId", version FROM sk_document_editors(${id}, ${actors}::text[])
  `
}

export async function canEditDocument(userId: string, id: string) {
  return !!userId && (await documentEditors(id, [userId])).length > 0
}

export function ticketSecret() {
  const key = process.env.AUTH_SECRET || process.env.NEXTAUTH_SECRET || process.env.AUTH_SESSION_SECRET || process.env.ENCRYPTION_SECRET
  if (!key) throw new Error("Missing signing secret")
  return key
}
