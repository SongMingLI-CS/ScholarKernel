import { createHash } from "node:crypto"
import { z } from "zod"
import { readBoundedTextDetailed, jsonError, jsonOk } from "@/lib/api-utils"
import { resolveUserIdFromRequest } from "@/lib/auth-user"
import { withPersonalOrganization } from "@/lib/auth/tenant"
import { normalizeSources } from "@/lib/source-metadata"

const message = z.object({
  role: z.enum(["user", "assistant", "system"]), content: z.string().max(2_000_000),
  sources: z.array(z.unknown()).max(200).optional(),
}).strict()
const request = z.object({
  expectedActor: z.string().min(1).max(255),
  batch: z.string().regex(/^[a-zA-Z0-9_-]{16,80}$/), index: z.number().int().min(0).max(100000),
  title: z.string().trim().max(500), isPinned: z.boolean(), messages: z.array(message).max(10000),
}).strict()

export async function POST(req: Request) {
  const userId = await resolveUserIdFromRequest(req)
  if (!userId) return jsonError("Unauthorized", 401)
  const body = await readBoundedTextDetailed(req)
  if (!body.ok) return jsonError("Invalid backup size or encoding", body.reason === "too_large" ? 413 : 400)
  const parsed = request.safeParse(await Promise.resolve().then(() => JSON.parse(body.text)).catch(() => null))
  if (!parsed.success) return jsonError("Invalid backup entry", 400)
  if (parsed.data.expectedActor !== userId) return jsonError("SessionChanged", 409)
  const { batch, index, title, isPinned, messages } = parsed.data
  const normalized = messages.map(m => ({ role: m.role, content: m.content, sources: normalizeSources(m.sources) }))
  if (normalized.some((m, i) => m.sources.length !== (messages[i]?.sources?.length ?? 0))) return jsonError("Invalid sources", 400)
  const receipt = `${batch}:${index}`
  const digest = createHash("sha256").update(JSON.stringify({ title, isPinned, normalized })).digest("hex")
  try {
    return await withPersonalOrganization(userId, async tx => {
      await tx.$queryRaw`SELECT pg_advisory_xact_lock(hashtext(${userId}), hashtext(${receipt}))::text`
      const existing = await tx.conversation.findFirst({
        where: { userId, importReceipt: receipt }, select: { id: true, importDigest: true },
      })
      if (existing) return existing.importDigest === digest ? jsonOk({ id: existing.id, replay: true }) : jsonError("ReceiptConflict", 409)
      const conversation = await tx.conversation.create({
        data: { userId, title: title || "新对话", isPinned, importReceipt: receipt, importDigest: digest },
        select: { id: true },
      })
      const start = Date.now() - normalized.length
      if (normalized.length) await tx.message.createMany({
        data: normalized.map(({ role, content, sources }, i) => ({
          conversationId: conversation.id, role, content, createdAt: new Date(start + i),
          ...(sources.length ? { metadata: { sources } } : {}),
        })),
      })
      return jsonOk({ id: conversation.id, replay: false }, { status: 201 })
    })
  } catch {
    return jsonError("Import failed", 500)
  }
}
