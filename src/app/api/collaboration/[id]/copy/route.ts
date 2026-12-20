import { z } from "zod"
import { jsonError, jsonOk, parseJsonBody } from "@/lib/api-utils"
import { resolveUserIdFromRequest } from "@/lib/auth-user"
import { withPersonalOrganization } from "@/lib/auth/tenant"
import { isAuthEnabled } from "@/lib/session-auth"

export async function POST(req: Request, ctx: { params: Promise<{ id: string }> }) {
  const userId = await resolveUserIdFromRequest(req)
  if (!userId || !isAuthEnabled()) return jsonError("Unauthorized", 401)
  const { id } = await ctx.params
  const input = z.object({ version: z.number().int().positive(), draftId: z.string().uuid() }).strict().safeParse(await parseJsonBody(req))
  if (!input.success) return jsonError("Invalid revision", 400)
  const { version, draftId } = input.data
  return withPersonalOrganization(userId, async tx => {
    const doc = await tx.document.findFirst({
      where: { id, conversation: { userId } }, select: { title: true, conversationId: true,
        revisions: { where: { version }, select: { content: true, state: true }, take: 1 } },
    })
    const source = doc?.revisions[0]
    if (!doc || !source) return jsonError("Not found", 404)
    const clientDraftId = `copy-${id}-${version}-${draftId}`
    const copy = await tx.document.upsert({
      where: { conversationId_clientDraftId: { conversationId: doc.conversationId, clientDraftId } },
      create: { conversationId: doc.conversationId, title: doc.title.slice(0, 450) + ` (v${version})`,
        content: source.content, clientDraftId }, update: {},
      select: { id: true, conversationId: true },
    })
    if (source.state) await tx.documentRevision.createMany({ data: [{
      documentId: copy.id, version: 1, actorId: userId, content: source.content, state: source.state,
    }], skipDuplicates: true })
    return jsonOk({ ...copy, withSnapshot: !!source.state })
  })
}
