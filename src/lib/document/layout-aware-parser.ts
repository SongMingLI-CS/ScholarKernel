import {
  formatAcademicChunksForContext,
  semanticChunkAcademicText,
  type AcademicChunk,
} from "@/lib/document/academic-semantic-chunker"
import { applyColumnReorder, type LayoutTextBlock, type PageGeometry } from "@/lib/document/column-reorder"
import { normalizeAcademicFormulas } from "@/lib/document/formula-normalizer"
import { extractDocxFromBuffer } from "@/lib/document/docx-text-extract"
import { checkExternalRequest, ProjectPolicyChanged, type ExternalRequestGuard } from "./external-request"
import { PARSE_LIMITS, ensureTextBudget, readBytes, validBox } from "./parse-limits"
import { extractPdfFromBuffer } from "@/lib/document/pdf-text-extract"

export type LayoutParseFormat = "pdf" | "docx" | "text" | "unknown"

export type LayoutParseResult = {
  text: string
  format: LayoutParseFormat
  layout: "single" | "double" | "unknown"
  parser: "local" | "external"
  blocks: number
  warnings: string[]
  chunks: AcademicChunk[]
  ragContext: string
  layoutBlocks?: LayoutTextBlock[]
}

export type ExternalLayoutParserRequest = {
  buffer: Buffer
  filename: string
  mimeType?: string
}

export type ExternalLayoutParser = (
  req: ExternalLayoutParserRequest
) => Promise<{ text: string; blocks?: LayoutTextBlock[] } | null>

let externalParserHook: ExternalLayoutParser | null = null

/** 生产环境可注入 Marker / MinerU 等外部版面解析器。 */
export function setExternalLayoutParser(parser: ExternalLayoutParser | null) {
  externalParserHook = parser
}

function safeEnv(name: string): string {
  try {
    const v = (process.env as Record<string, string | undefined> | undefined)?.[name]
    return typeof v === "string" ? v.trim() : ""
  } catch {
    return ""
  }
}

const DEFAULT_LAYOUT_PARSER_TIMEOUT_MS = 15_000

function layoutParserTimeoutMs(): number {
  const raw = Number.parseInt(safeEnv("LAYOUT_PARSER_TIMEOUT_MS"), 10)
  return Number.isFinite(raw) && raw > 0 ? raw : DEFAULT_LAYOUT_PARSER_TIMEOUT_MS
}

/** 给不可取消的外部调用套一层时限；至少保证调用方不会一起挂住。 */
function withTimeout<T>(promise: Promise<T>, timeoutMs: number, label: string): Promise<T> {
  return new Promise<T>((resolve, reject) => {
    const timer = setTimeout(() => reject(new Error(`${label}:timeout`)), timeoutMs)
    promise.then(
      (value) => {
        clearTimeout(timer)
        resolve(value)
      },
      (error) => {
        clearTimeout(timer)
        reject(error)
      }
    )
  })
}

/**
 * 外部版面解析器是**可选增强层**：任何失败（抛错 / 超时 / 非 JSON / 非 2xx）
 * 都必须降级到本地解析，而不是把整次文档摄取一起弄失败。
 */
async function callExternalLayoutParser(
  buffer: Buffer,
  filename: string,
  mimeType: string | undefined,
  warnings: string[],
  guard: ExternalRequestGuard,
): Promise<{ text: string; blocks?: LayoutTextBlock[] } | null> {
  const hook = externalParserHook
  const url = safeEnv("LAYOUT_PARSER_URL")
  if (!hook && !url) return null

  await checkExternalRequest(guard)
  const timeoutMs = layoutParserTimeoutMs()

  try {
    if (hook) {
      // 同步抛错与永不 resolve 都要处理：前者由 Promise.resolve 捕获，
      // 后者由 withTimeout 兜住。
      return await withTimeout(
        Promise.resolve(hook({ buffer, filename, mimeType })),
        timeoutMs,
        "ExternalParser"
      )
    }

    const apiKey = safeEnv("LAYOUT_PARSER_API_KEY")
    const headers: Record<string, string> = {}
    if (apiKey) headers["Authorization"] = `Bearer ${apiKey}`

    const timeout = AbortSignal.timeout(timeoutMs)
    const signal = guard.signal ? AbortSignal.any([timeout, guard.signal]) : timeout

    const body = new FormData()
    body.append("file", new Blob([new Uint8Array(buffer)], { type: mimeType }), filename)
    let res = await fetch(url, { method: "POST", headers, body, signal, redirect: "error" })
    // 仅明确拒绝 multipart 时才切换格式；未知网络错误可能意味着对方已接收文件。
    if (res.status === 415 && !signal.aborted) {
      await res.body?.cancel()
      await checkExternalRequest(guard)
      signal.throwIfAborted()
      res = await fetch(url, {
        method: "POST", redirect: "error",
        headers: { ...headers, "content-type": "application/json" },
        body: JSON.stringify({
          filename,
          mimeType,
          content_base64: buffer.toString("base64"),
        }),
        signal,
      })
    }
    if (!res.ok) {
      await res.body?.cancel().catch(() => undefined)
      warnings.push(`ExternalParserHttp:${res.status}`)
      return null
    }

    const data = JSON.parse(new TextDecoder("utf-8", { fatal: true }).decode(await readBytes(res, PARSE_LIMITS.responseBytes))) as {
      text?: string
      markdown?: string
      blocks?: LayoutTextBlock[]
    }
    const text = (data.text ?? data.markdown ?? "").trim()
    if (!text) return null
    const blocks = data.blocks
    return { text, blocks }
  } catch (error) {
    guard.signal?.throwIfAborted()
    if (error instanceof ProjectPolicyChanged) throw error
    // Provider errors may echo document text, signed URLs or request headers.
    const timeout = error instanceof Error && (error.name === "TimeoutError" || error.message === "ExternalParser:timeout")
    console.warn("[layout-parser] external parser unavailable; using local extraction")
    warnings.push(timeout ? "ExternalParserUnavailable:timeout" : "ExternalParserUnavailable")
    return null
  }
}

function detectFormat(filename: string, mimeType?: string): LayoutParseFormat {
  const lower = filename.toLowerCase()
  if (lower.endsWith(".pdf") || mimeType === "application/pdf") return "pdf"
  if (lower.endsWith(".docx") || mimeType === "application/vnd.openxmlformats-officedocument.wordprocessingml.document")
    return "docx"
  if (/\.(txt|md|tex|bib)$/i.test(lower)) return "text"
  return "unknown"
}

function cleanAcademicNoise(text: string): string {
  return text
    .replace(/\f/g, "\n")
    .replace(/[\u0000-\u0008\u000b\u000c\u000e-\u001f]/g, "")
    .replace(/[ \t]+\n/g, "\n")
    .replace(/\n{4,}/g, "\n\n\n")
    .trim()
}

function finalizeParseResult(input: {
  text: string
  format: LayoutParseFormat
  layout: "single" | "double" | "unknown"
  parser: "local" | "external"
  blocks: number
  warnings: string[]
  layoutBlocks?: LayoutTextBlock[]
  pageGeometries?: PageGeometry[]
}): LayoutParseResult {
  ensureTextBudget(input.text)
  const chunks = semanticChunkAcademicText({
    text: input.text,
    blocks: input.layoutBlocks,
    pageGeometries: input.pageGeometries,
  })
  if (chunks.length > PARSE_LIMITS.chunks) throw new Error("InvalidChunkCount")
  return {
    text: input.text,
    format: input.format,
    layout: input.layout,
    parser: input.parser,
    blocks: input.blocks,
    warnings: input.warnings,
    chunks,
    ragContext: formatAcademicChunksForContext(chunks),
    layoutBlocks: input.layoutBlocks,
  }
}

function completeLayout(text: string, blocks: LayoutTextBlock[]) {
  let total = -1
  for (const block of blocks) {
    if (!block || typeof block.text !== "string" || !block.text.trim() ||
      !Number.isSafeInteger(block.page) || block.page < 1 || block.page > PARSE_LIMITS.coordinatePages ||
      (block.bbox !== undefined && !validBox(block.bbox)) ||
      (block.width !== undefined && (!Number.isFinite(block.width) || block.width < 0))) return
    const point = Number.isFinite(block.x) && Number.isFinite(block.y)
    if (!point && !(block.x == null && block.y == null && validBox(block.bbox))) return
    total += block.text.length + 1
    if (total > PARSE_LIMITS.textChars) return
  }
  // Individually valid boxes do not prove the parser returned every paragraph.
  // Use the text as the authority, including repeated lines, punctuation and formulas.
  const normalize = (s: string) => s.trim().replace(/\s+/gu, " ")
  if (normalize(blocks.map(b => b.text).join("\n")) !== normalize(text)) return
  return blocks.map(b => ({ ...b, x: b.x ?? b.bbox![0], y: b.y ?? 1 - b.bbox![1] }))
}

export async function parseLayoutAwareDocument(input: {
  buffer: Buffer
  filename: string
  mimeType?: string
  localOnly?: boolean
} & ExternalRequestGuard): Promise<LayoutParseResult> {
  input.signal?.throwIfAborted()
  const warnings: string[] = []
  const format = detectFormat(input.filename, input.mimeType)

  const external = input.localOnly ? null : await callExternalLayoutParser(input.buffer, input.filename, input.mimeType, warnings, input)
  input.signal?.throwIfAborted()
  if (external && (typeof external.text !== "string" || !external.text.trim())) {
    warnings.push("ExternalParserUnavailable")
  } else if (external?.text && external.text.length > PARSE_LIMITS.textChars) {
    warnings.push("ExternalParserOverBudget")
  } else if (external?.text) {
    const raw = external.blocks
    // Partial coordinates can silently drop the rest of a paper when the
    // reordering path rebuilds text from blocks. Fall back as a whole.
    let usable: LayoutTextBlock[] | undefined
    if (Array.isArray(raw) && raw.length > PARSE_LIMITS.coordinateBlocks) {
      warnings.push("CoordinateBudgetExceeded")
    } else if (Array.isArray(raw) && raw.length) {
      usable = completeLayout(external.text, raw)
      if (!usable) warnings.push("CoordinatesUnavailable")
    }
    // 外部解析器已产出最终阅读顺序：只在有坐标块时按栏重排，禁止纯文本启发式再次改写。
    const reordered = applyColumnReorder(external.text, usable)
    const normalized = normalizeAcademicFormulas(cleanAcademicNoise(reordered.text))
    return finalizeParseResult({
      text: normalized,
      format,
      layout: reordered.layout,
      parser: "external",
      blocks: reordered.blocks,
      warnings,
      layoutBlocks: usable,
    })
  }

  let rawText = ""
  let blocks: LayoutTextBlock[] = []
  let pageGeometries: PageGeometry[] = []

  if (format === "pdf") {
    const pdf = extractPdfFromBuffer(input.buffer)
    rawText = pdf.text
    if (pdf.blocks.length > PARSE_LIMITS.coordinateBlocks || pdf.pageGeometries.length > PARSE_LIMITS.coordinatePages) {
      warnings.push("CoordinateBudgetExceeded")
    } else {
      blocks = pdf.blocks
      pageGeometries = pdf.pageGeometries
    }
    if (!rawText.trim()) warnings.push("PdfExtractEmpty")
  } else if (format === "docx") {
    try {
      rawText = extractDocxFromBuffer(input.buffer)
    } catch {
      warnings.push("DocxExtractFailed")
      rawText = ""
    }
  } else if (format === "text") {
    rawText = input.buffer.toString("utf8")
  } else {
    rawText = input.buffer.toString("utf8")
    warnings.push("UnknownFormatFallbackUtf8")
  }

  ensureTextBudget(rawText)
  const reordered = applyColumnReorder(
    rawText,
    blocks.length ? blocks : undefined,
    pageGeometries.length ? pageGeometries : undefined,
    // 仅 PDF（且显式开启）才允许纯文本奇偶行重排；docx / md / txt 一律保持原序。
    { plainTextHeuristic: format === "pdf" && safeEnv("DOC_COLUMN_REORDER_PLAINTEXT") === "1" }
  )
  const normalized = normalizeAcademicFormulas(cleanAcademicNoise(reordered.text))

  return finalizeParseResult({
    text: normalized,
    format,
    layout: reordered.layout,
    parser: "local",
    blocks: reordered.blocks,
    warnings,
    layoutBlocks: blocks.length ? blocks : undefined,
    pageGeometries: pageGeometries.length ? pageGeometries : undefined,
  })
}

export function isLayoutAwareBinaryPath(path: string): boolean {
  const lower = path.toLowerCase()
  return lower.endsWith(".pdf") || lower.endsWith(".docx")
}
