import { PARSE_LIMITS, readBytes } from "@/lib/document/parse-limits"
import { enforceRateLimit } from "@/lib/rate-limit"
import { jsonError, jsonOk } from "@/lib/api-utils"
import { resolveUserIdFromRequest } from "@/lib/auth-user"
import { parseLayoutAwareDocument } from "@/lib/document/layout-aware-parser"

export const runtime = "nodejs"

const MAX_UPLOAD_BYTES = PARSE_LIMITS.multipartBytes

export async function POST(req: Request) {
  try {
    // 与 /api/source 同一条原则：路由自己不验，就只剩中间件一道门。
    // 放在读 body 之前 —— 未登录的请求不该先把 8MB 上传读进内存。
    const userId = await resolveUserIdFromRequest(req)
    if (!userId) return jsonError("Unauthorized", 401)
    const limited = await enforceRateLimit(req, "parse", { userId })
    if (limited) return limited

    // 先看声明体积再解析：req.formData() 会把整个 body 读进内存，
    // 放在它之后比对 file.size 无法阻止超大请求占用内存。
    const declared = Number(req.headers.get("content-length") ?? "")
    if (Number.isFinite(declared) && declared > MAX_UPLOAD_BYTES) {
      return jsonError("FileTooLarge", 413)
    }

    const data = await readBytes(req, MAX_UPLOAD_BYTES)
    const form = await new Response(data, { headers: req.headers }).formData()
    const file = form.get("file")
    if (!(file instanceof Blob)) {
      return jsonError("MissingFile", 400)
    }
    if (file.size > MAX_UPLOAD_BYTES) {
      return jsonError("FileTooLarge", 413)
    }

    const filename =
      file instanceof File && file.name.trim()
        ? file.name.trim()
        : typeof form.get("filename") === "string"
          ? String(form.get("filename"))
          : "upload.bin"

    const buffer = Buffer.from(await file.arrayBuffer())
    // Instant uploads default to local server parsing. Explicit opt-in also requires current tenant permission.
    let localOnly = true
    let beforeRequest: (() => Promise<void>) | undefined
    if (process.env.ENABLE_REMOTE_INSTANT_PARSE === "1") {
      const { withPersonalOrganization } = await import("@/lib/auth/tenant")
      const { projectProvidersAllowed } = await import("@/lib/retrieval/project-policy")
      const allowed = () => withPersonalOrganization(userId, tx => projectProvidersAllowed(tx, userId))
      localOnly = !await allowed()
      beforeRequest = async () => {
        if (process.env.ENABLE_REMOTE_INSTANT_PARSE !== "1" || !await allowed()) throw new Error("ProviderPolicyChanged")
        }
    }
    const parsed = await parseLayoutAwareDocument({
      localOnly, beforeRequest, signal: req.signal,
      buffer,
      filename,
      mimeType: file.type || undefined,
    })

    return jsonOk({
      text: parsed.text,
      format: parsed.format,
      layout: parsed.layout,
      parser: parsed.parser,
      blocks: parsed.blocks,
      warnings: parsed.warnings,
      chunks: parsed.chunks,
      ragContext: parsed.ragContext,
    })
  } catch (e) {
    // 不把内部异常文本回显给客户端（可能包含绝对路径/解析器细节），详细内容只进日志
    if (e instanceof Error && ["ByteBudgetExceeded", "TextBudgetExceeded", "InvalidChunkCount"].includes(e.message)) return jsonError("ParseBudgetExceeded", 413)
    if (e instanceof Error && e.message === "ProviderPolicyChanged") return jsonError("ProviderPolicyChanged", 403)
    console.error("[documents/parse] failed")
    return jsonError("ParseFailed", 500)
  }
}
