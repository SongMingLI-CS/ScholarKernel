import { resolveUserIdFromRequest } from "@/lib/auth-user"
import { jsonError, jsonOk, parseJsonBody } from "@/lib/api-utils"
import { withOrganization } from "@/lib/auth/rbac"
import { enforceRateLimit } from "@/lib/rate-limit"
import { objectStore } from "@/lib/storage/object-store"
import { parseBibliography } from "@/lib/document/bibliography"
import { enqueueDocuments } from "@/lib/document/worker"

export async function POST(req: Request) {
  const userId = await resolveUserIdFromRequest(req)
  if (!userId) return jsonError("Unauthorized", 401)
  const limited = await enforceRateLimit(req, "parse", { userId })
  if (limited) return limited
  const body = await parseJsonBody<{ id?: string; projectId?: string; bibliography?: string }>(req)
  if (!body) return jsonError("Invalid request", 400)
  if (!process.env.REDIS_URL) return jsonError("Worker unavailable", 503)
  let documents: { id: string; userId: string }[]
  if (typeof body.id === "string" && body.id) {
    const id = body.id
    const doc = await withOrganization(userId, userId, "read", tx => tx.libraryDocument.findFirst({ where: { id, userId } }))
    if (!doc?.objectKey || !doc.mimeType || !doc.size) return jsonError("Not found", 404)
    if (doc.status === "ready") return jsonOk({ ids: [id], status: "ready" })
    try {
      if (!await objectStore().matches(doc.objectKey, doc.mimeType, doc.size)) return jsonError("Invalid upload", 400)
    } catch { return jsonError("Upload not available", 409) }
    await withOrganization(userId, userId, "write", tx => tx.libraryDocument.updateMany({
      where: { id, userId, status: { in: ["uploading", "failed"] } }, data: { status: "queued" },
    }))
    documents = [{ id, userId }]
  } else {
    const { projectId, bibliography } = body
    if (typeof projectId !== "string" || typeof bibliography !== "string") return jsonError("Invalid request", 400)
    let entries
    try { entries = parseBibliography(bibliography) } catch { return jsonError("Invalid bibliography", 400) }
    if (!entries.length) return jsonError("No references", 400)
    const added = await withOrganization(userId, userId, "write", async tx => {
      if (!await tx.project.findFirst({ where: { id: projectId, userId } })) return null
      return tx.libraryDocument.createManyAndReturn({
        data: entries.map(entry => ({ ...entry, userId, projectId })), skipDuplicates: true,
        select: { id: true, userId: true },
      })
    })
    if (!added) return jsonError("Project not found", 404)
    documents = added
  }
  await enqueueDocuments(documents)
  return jsonOk({ ids: documents.map(doc => doc.id), status: "queued" }, { status: 202 })
}
