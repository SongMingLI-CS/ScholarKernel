import { resolveUserIdFromRequest } from "@/lib/auth-user"
import { jsonError, jsonOk } from "@/lib/api-utils"
import { withOrganization } from "@/lib/auth/rbac"
import { objectStore } from "@/lib/storage/object-store"

export async function GET(req: Request, ctx: { params: Promise<{ id: string }> }) {
  const userId = await resolveUserIdFromRequest(req)
  if (!userId) return jsonError("Unauthorized", 401)
  const { id } = await ctx.params
  const params = new URL(req.url).searchParams
  const chunkId = params.get("chunkId")
  const doc = await withOrganization(userId, userId, "read", tx => tx.libraryDocument.findFirst({
    where: { id, userId, status: "ready" },
    select: { title: true, objectKey: true, mimeType: true, size: true, chunks: {
      where: chunkId ? { id: chunkId } : {}, take: 1, orderBy: { ordinal: "asc" }, select: { text: true, page: true, pageBasis: true, bbox: true },
    } },
  }))
  if (!doc || !doc.chunks.length) return jsonError("Not found", 404)
  if (doc.mimeType !== "application/pdf" || !doc.objectKey || !doc.size) {
    return new Response(doc.chunks[0].text, { headers: { "Content-Type": "text/plain; charset=utf-8", "Cache-Control": "private, no-store" } })
  }
  if (params.has("metadata")) return jsonOk({ title: doc.title, ...doc.chunks[0] }, { headers: { "Cache-Control": "private, no-store" } })
  return new Response(await objectStore().read(doc.objectKey, doc.size), {
    headers: { "Content-Type": "application/pdf", "Cache-Control": "private, no-store", "X-Content-Type-Options": "nosniff" },
  })
}
