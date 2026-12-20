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
  const body = await parseJsonBody<{ id?: string; generation?: number; projectId?: string; bibliography?: string }>(req)
  if (!body || (body.generation != null && (!Number.isSafeInteger(body.generation) || body.generation < 0))) return jsonError("Invalid request", 400)
  if (!process.env.REDIS_URL) return jsonError("Worker unavailable", 503)
  let counts: { distinctValid: number; inserted: number; alreadyPresent: number } | undefined
  let documents: { id: string; userId: string; ingestGeneration: number }[]
  if (typeof body.id === "string" && body.id) {
    const id = body.id
    const doc = await withOrganization(userId, userId, "read", tx => tx.libraryDocument.findFirst({
      where: { id, userId, organizationId: userId }, select: {
        status: true, ingestGeneration: true, ingestError: true, objectKey: true, mimeType: true, size: true, sourceKey: true,
      },
    }))
    if (!doc) return jsonError("Not found", 404)
    if (body.generation !== undefined && body.generation !== doc.ingestGeneration) {
      return jsonOk({ error: "GenerationChanged", code: "GENERATION_CHANGED" }, { status: 409 })
    }
    if (doc.status === "failed" && doc.ingestError === "invalid_source") return jsonError("Invalid source", 422)
    if (doc.status === "ready") return jsonOk({ ids: [id], status: "ready" })
    if (doc.status === "processing" || doc.status === "queued") return jsonOk({ ids: [id], status: doc.status }, { status: 202 })
    if (doc.status !== "uploading" && doc.status !== "failed") return jsonError("Not found", 404)
    if (doc.objectKey && process.env.PROJECT_FILE_HOSTING === "0") return jsonError("File hosting disabled", 403)
    if (doc.objectKey && doc.mimeType && doc.size) {
      try {
        if (!await objectStore().matches(doc.objectKey, doc.mimeType, doc.size)) return jsonError("Invalid upload", 400)
      } catch { return jsonError("Upload not available", 409) }
    } else if (!doc.sourceKey || doc.objectKey) {
      return jsonError("Not found", 404)
    }
    // Two manual retries may race. Only one reopens the failed generation;
    // preserve its checkpoints, while clearing the bounded failure budget.
    const current = await withOrganization(userId, userId, "write", async tx => {
      const result = await tx.libraryDocument.updateMany({
        where: { id, userId, organizationId: userId, status: doc.status, ingestGeneration: doc.ingestGeneration },
        data: {
          status: "queued", ingestFailures: 0, ingestError: null, ingestLeaseUntil: null, ingestRetryAt: null,
          ...(doc.status === "failed" ? { ingestGeneration: { increment: 1 } } : {}),
        },
      })
      const row = await tx.libraryDocument.findFirst({
        where: { id, userId, organizationId: userId }, select: { id: true, userId: true, status: true, ingestGeneration: true },
      })
      return row && { ...row, dispatch: result.count === 1 }
    })
    if (!current) return jsonError("Not found", 404)
    if (!current.dispatch || current.status !== "queued") return jsonOk({ ids: [id], status: current.status })
    documents = [{ id: current.id, userId: current.userId, ingestGeneration: current.ingestGeneration }]
  } else {
    const { projectId, bibliography } = body
    if (typeof projectId !== "string" || typeof bibliography !== "string") return jsonError("Invalid request", 400)
    let entries
    try { entries = parseBibliography(bibliography) } catch { return jsonError("Invalid bibliography", 400) }
    if (!entries.length) return jsonError("No references", 400)
    const added = await withOrganization(userId, userId, "write", async tx => {
      if (!await tx.project.findFirst({ where: { id: projectId, userId, organizationId: userId } })) return null
      return tx.libraryDocument.createManyAndReturn({
        data: entries.map(entry => ({ ...entry, userId, projectId, organizationId: userId })), skipDuplicates: true,
        select: { id: true, userId: true, ingestGeneration: true },
      })
    })
    if (!added) return jsonError("Project not found", 404)
    counts = { distinctValid: entries.length, inserted: added.length, alreadyPresent: entries.length - added.length }
    documents = added
  }
  if (documents.length) await enqueueDocuments(documents)
  return jsonOk({ ...counts, ids: documents.map(doc => doc.id), status: "queued" }, { status: 202 })
}
