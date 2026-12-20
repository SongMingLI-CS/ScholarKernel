import { resolveUserIdFromRequest } from "@/lib/auth-user"
import { jsonError, jsonOk, parseJsonBody } from "@/lib/api-utils"
import { withOrganization } from "@/lib/auth/rbac"
import { enforceRateLimit } from "@/lib/rate-limit"
import { randomUUID } from "node:crypto"
import { objectStore, validateUpload } from "@/lib/storage/object-store"

export async function POST(req: Request) {
  const userId = await resolveUserIdFromRequest(req)
  if (!userId) return jsonError("Unauthorized", 401)
  const limited = await enforceRateLimit(req, "parse", { userId })
  if (limited) return limited
  const body = await parseJsonBody<{ filename: string; mimeType: string; size: number; projectId: string }>(req)
  if (typeof body?.filename !== "string" || typeof body.projectId !== "string" ||
      !validateUpload(body.filename, body.mimeType, body.size)) return jsonError("Invalid upload", 400)
  if (process.env.PROJECT_FILE_HOSTING === "0") return jsonError("File hosting disabled", 403)
  const { projectId, filename: title, mimeType, size } = body
  const id = randomUUID()
  const objectKey = "manuscripts/" + id
  try {
    const uploadUrl = await objectStore().signUpload(objectKey, mimeType, size)
    const document = await withOrganization(userId, userId, "write", async tx => {
      if (!await tx.project.findFirst({ where: { id: projectId, userId, organizationId: userId } })) return null
      return tx.libraryDocument.create({ data: { id, projectId, userId, organizationId: userId, title, mimeType, size, objectKey, status: "uploading" } })
    })
    if (!document) return jsonError("Project not found", 404)
    return jsonOk({ id, uploadUrl, expiresIn: 300, headers: { "Content-Type": mimeType, "If-None-Match": "*" } },
      { headers: { "Cache-Control": "no-store" } })
  } catch { return jsonError("Upload unavailable", 503) }
}
