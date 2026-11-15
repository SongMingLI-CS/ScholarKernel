import type { AcademicSearchHit, AcademicSearchResponse } from "@/lib/tools/search-tool"
import {
  RERANK_FINAL_TOP_K,
  RETRIEVAL_RECALL_TOP_K,
} from "@/lib/document/rerank-gateway"
import { canonicalUrlKey } from "@/lib/document/rerank-gateway"
import { truncateUtf16 } from "@/lib/text-truncate"

/** 第一阶段宽召回 TopK（Tavily advanced） */
export const DEFAULT_ACADEMIC_SEARCH_MAX_RESULTS = RETRIEVAL_RECALL_TOP_K

/** 第二阶段重排后写入上下文的精选条数 */
export { RERANK_FINAL_TOP_K, RETRIEVAL_RECALL_TOP_K }

/** 单条摘要写入上下文时的最大字符数（仅截断 snippet，不截断 title/url） */
export const DEFAULT_SNIPPET_CONTEXT_CHARS = 480

const BROAD_TOPIC_RE =
  /\b(LLM|large language model|GPT|transformer|computer vision|NLP|deep learning|machine learning|reinforcement learning|diffusion|multimodal|agent|foundation model)\b/i

const SURVEY_PROGRESS_RE =
  /综述|文献综述|研究进展|核心进展|发展现状|前沿|最新进展|state[\s-]?of[\s-]?the[\s-]?art|survey|review\s+paper|literature\s+review|research\s+progress|recent\s+advances|overview/i

export function truncateSnippet(text: string, maxChars: number): string {
  const t = text.trim()
  if (!maxChars || t.length <= maxChars) return t
  return truncateUtf16(t, maxChars, "…")
}

/** 宽泛主题：短 query、无具体论文标题、或命中常见领域词 */
export function isBroadTopicQuery(draftQuery: string, userInput?: string): boolean {
  const q = draftQuery.trim()
  if (!q) return false
  if (q.length > 120) return false
  if (/\barxiv:\d{4}\.\d{4,5}\b/i.test(q)) return false
  if (/full paper|doi:|10\.\d{4,}\//i.test(q)) return false
  if (BROAD_TOPIC_RE.test(q)) return true
  const u = (userInput ?? "").trim()
  if (u && BROAD_TOPIC_RE.test(u) && q.split(/\s+/).length <= 14) return true
  return q.split(/\s+/).length <= 6 && /research|papers|survey|latest|recent/i.test(q)
}

export function isSurveyOrProgressTopic(text: string): boolean {
  return SURVEY_PROGRESS_RE.test(text.trim())
}

/** 中文口语化检索意图词，属于查询外壳而非主题本身。 */
const CN_QUERY_FILLER_RE =
  /(帮我|请|麻烦|想|要|需要|一下|一份|一个|关于|有关|调研|梳理|总结|介绍|综述|文献综述|研究进展|核心进展|最新进展|发展现状|前沿|现状|应用|相关)/g

function stripChineseQueryFiller(text: string): string {
  return text
    .replace(CN_QUERY_FILLER_RE, " ")
    .replace(/[，。！？、；：“”‘’（）【】]/g, " ")
    .replace(/\s+/g, " ")
    .trim()
}

/** 从 query / 用户输入提取核心主题词（用于扩写） */
export function extractResearchTopic(userInput: string, draftQuery?: string): string {
  const q = (draftQuery ?? "").trim()
  const u = userInput.trim()

  for (const src of [q, u]) {
    const m = src.match(
      /\b((?:large language models?|LLMs?|computer vision|natural language processing|deep learning|machine learning|reinforcement learning|diffusion models?|multimodal|foundation models?|Mamba|Transformer))\b/i
    )
    if (m?.[1]) return m[1]
  }

  const cnMap: Array<[RegExp, string]> = [
    [/大语言模型|语言模型|LLM/i, "large language models"],
    [/计算机视觉|视觉/i, "computer vision"],
    [/自然语言|NLP/i, "natural language processing"],
    [/深度学习/i, "deep learning"],
    [/机器学习/i, "machine learning"],
    [/强化学习/i, "reinforcement learning"],
  ]
  for (const [re, en] of cnMap) {
    if (re.test(u) || re.test(q)) return en
  }

  const source = q || u
  const cleaned = source
    .replace(/[\u4e00-\u9fff]+/g, " ")
    .replace(/\b(survey|review|research|papers|arxiv|latest|recent|202[4-6])\b/gi, " ")
    .replace(/\s+/g, " ")
    .trim()

  if (cleaned.length >= 3 && cleaned.length <= 80) return cleaned

  // 纯中文主题（如「图神经网络推荐系统」「联邦学习隐私保护」）不在映射表里时，
  // 不能退化成 "AI research" —— 那会让检索完全跑偏。保留去掉意图词后的中文主题。
  if (/[\u4e00-\u9fff]/.test(source)) {
    const cn = stripChineseQueryFiller(source)
    if (cn.length >= 2) return cn.slice(0, 60)
  }

  return "AI research"
}

/**
 * 关键词多样化：宽泛主题 → 多组英文检索式，供并行分批检索。
 */
export function expandSearchQueries(userInput: string, draftQuery: string): string[] {
  const topic = extractResearchTopic(userInput, draftQuery)
  const yearSpan = "2024 2025 2026"
  return [
    `Recent ${topic} survey ${yearSpan} arxiv`,
    `State-of-the-art ${topic} architectures research papers`,
    `Core ${topic} research papers ${yearSpan} arxiv`,
  ]
}

/** 综述类 / 核心进展类：双路检索（Survey + Methodology） */
export function resolveResearchQueryList(
  payload: Record<string, unknown>,
  draftQuery: string,
  userInput: string
): string[] {
  const fromPlanner = payload["search_queries"]
  if (Array.isArray(fromPlanner) && fromPlanner.length) {
    return fromPlanner.map((q) => String(q).trim()).filter(Boolean).slice(0, 4)
  }
  if (isBroadTopicQuery(draftQuery, userInput)) {
    return expandSearchQueries(userInput, draftQuery)
  }
  return [draftQuery.trim()].filter(Boolean)
}

export function buildDualSearchQueries(userInput: string, draftQuery?: string): [string, string] {
  const topic = extractResearchTopic(userInput, draftQuery)
  return [
    `${topic} survey review literature ${draftQuery?.includes("202") ? "" : "2024 2025 2026 "}arxiv`,
    `${topic} state-of-the-art core models methodology architecture research papers arxiv`,
  ]
}

export function formatResearchHitLines(
  results: AcademicSearchHit[],
  snippetMaxChars = DEFAULT_SNIPPET_CONTEXT_CHARS
): string[] {
  return results.map((r, i) => {
    const sid = r.source_id?.trim() ? r.source_id.trim() : String(i + 1)
    const page = r.pageNumber ? `\n   来源页码: PDF 第 ${r.pageNumber} 页${r.section ? ` · ${r.section}` : ""}` : ""
    const snippet = r.snippet?.trim()
      ? `\n   摘要: ${truncateSnippet(r.snippet, snippetMaxChars)}`
      : ""
    return `[${sid}] ${r.title} (${r.url})${page}${snippet}`
  })
}

export function formatResearchResultsForContext(
  out: Pick<AcademicSearchResponse, "query" | "total" | "status" | "results">,
  citationsMarkdown: string,
  snippetMaxChars = DEFAULT_SNIPPET_CONTEXT_CHARS
): string {
  const refLines = formatResearchHitLines(out.results ?? [], snippetMaxChars)
  return [
    "【academicSearch 工具结果 — 已同步至会话上下文】",
    `query: ${out.query}`,
    `total: ${out.total}`,
    `status: ${out.status}`,
    "",
    "检索到的文献摘要 (tool result / references):",
    ...refLines,
    citationsMarkdown ? ["", citationsMarkdown].join("\n") : "",
  ]
    .filter(Boolean)
    .join("\n")
}

export function mergeAcademicSearchHits(
  existing: AcademicSearchHit[],
  incoming: AcademicSearchHit[]
): AcademicSearchHit[] {
  const seen = new Set<string>()
  const merged: AcademicSearchHit[] = []

  for (const r of [...existing, ...incoming]) {
    const url = r.url?.trim()
    if (!url || seen.has(url)) continue
    seen.add(url)
    merged.push({ ...r, source_id: "" })
  }

  return merged.map((r, idx) => ({ ...r, source_id: String(idx + 1) }))
}

/** Reciprocal rank fusion over independently ranked retriever lists. */
export function fuseAcademicSearchHits(
  rankedLists: AcademicSearchHit[][],
  topK = 10,
  rrfK = 60
): AcademicSearchHit[] {
  const limit = Number.isFinite(topK) ? Math.max(0, Math.trunc(topK)) : 0
  const k = Number.isFinite(rrfK) ? Math.max(1, Math.trunc(rrfK)) : 60
  if (limit === 0) return []

  const fused = new Map<string, { hit: AcademicSearchHit; score: number; firstSeen: number }>()
  let sequence = 0
  for (const list of rankedLists) {
    const seenInList = new Set<string>()
    for (let rank = 0; rank < list.length; rank += 1) {
      const hit = list[rank]!
      const key = canonicalUrlKey(hit.url) || hit.title.trim().toLocaleLowerCase("en-US")
      if (!key || seenInList.has(key)) continue
      seenInList.add(key)
      const existing = fused.get(key)
      const score = 1 / (k + rank + 1)
      if (existing) {
        existing.score += score
        existing.hit = {
          ...hit,
          ...existing.hit,
          snippet: existing.hit.snippet || hit.snippet,
          pageNumber: existing.hit.pageNumber ?? hit.pageNumber,
          documentId: existing.hit.documentId ?? hit.documentId,
          chunkId: existing.hit.chunkId ?? hit.chunkId,
          section: existing.hit.section ?? hit.section,
        }
      } else {
        fused.set(key, { hit, score, firstSeen: sequence++ })
      }
    }
  }

  return [...fused.values()]
    .sort((a, b) => b.score - a.score || a.firstSeen - b.firstSeen)
    .slice(0, limit)
    .map(({ hit, score }, index) => ({ ...hit, source_id: String(index + 1), rrfScore: score }))
}

export function mergeAcademicSearchResponses(
  responses: AcademicSearchResponse[],
  combinedQuery: string
): AcademicSearchResponse {
  if (!responses.length) {
    return {
      provider: "tavily",
      query: combinedQuery,
      academicOnly: true,
      total: 0,
      results: [],
      status: "failed",
      message: "无检索响应",
    }
  }

  const mergedHits = mergeAcademicSearchHits([], responses.flatMap((r) => r.results ?? []))
  const anyOk = responses.some((r) => r.status === "ok" && (r.results?.length ?? 0) > 0)
  const allFailed = responses.every((r) => r.status === "failed")
  const academicOnly = responses.every((r) => r.academicOnly)

  let status: AcademicSearchResponse["status"] = "ok"
  let message: string | undefined

  if (mergedHits.length === 0) {
    if (allFailed) {
      status = "failed"
      message = responses.find((r) => r.message)?.message
    } else {
      status = "empty"
      message = responses.find((r) => r.message)?.message
    }
  } else if (!anyOk && mergedHits.length > 0) {
    status = "ok"
  }

  return {
    provider: responses[0]!.provider,
    query: combinedQuery,
    academicOnly,
    total: mergedHits.length,
    results: mergedHits,
    status,
    ...(message ? { message } : {}),
  }
}

/** 子任务 JSON 中保留全部引用元数据，仅压缩摘要预览 */
export function serializeResearchOutputForReasoning(output: Record<string, unknown>) {
  const results = Array.isArray(output["results"]) ? (output["results"] as AcademicSearchHit[]) : []
  const references = results.map((r, i) => {
    const sid = r.source_id?.trim() ? r.source_id.trim() : String(i + 1)
    return {
      source_id: sid,
      title: r.title,
      url: r.url,
      publishedAt: r.publishedAt,
      ...(r.pageNumber ? { pageNumber: r.pageNumber } : {}),
      ...(r.section ? { section: r.section } : {}),
      snippet_preview: r.snippet?.trim()
        ? truncateSnippet(r.snippet, 360)
        : undefined,
    }
  })

  return {
    search_status: "ok" as const,
    query: output["query"],
    total: output["total"],
    provider: output["provider"],
    references,
  }
}

const REASONING_JSON_MARKER = "已完成子任务结果（JSON）："
const CLAMP_TRUNC_NOTE = "\n\n[...truncated by contextLimit...]"
const CLAMP_JSON_NOTE = "\n\n[...subtask JSON truncated; full references kept above...]"
const CLAMP_SHORT_NOTE = "\n\n[...truncated]"

/**
 * 推理 prompt 截断：保留用户需求与完整参考文献块，仅压缩 JSON 段。
 *
 * 上限是硬约束 —— 这个 `limit` 来自 `inference.contextLimit`，唯一作用就是
 * 把 prompt 压进模型上下文窗口，返回超出即等于没有截断。
 * 截断提示语本身也计入预算（原实现把提示语加在 `slice(0, lim)` 之后，
 * 且用 `Math.max(200, reserved)` 硬塞 JSON 片段，实测可超出 35 / 15 字符）。
 */
export function clampReasoningPrompt(text: string, limit: number | undefined): string {
  const lim = typeof limit === "number" && Number.isFinite(limit) ? Math.max(0, Math.floor(limit)) : 0
  if (!lim || text.length <= lim) return text

  const markerIdx = text.indexOf(REASONING_JSON_MARKER)
  if (markerIdx < 0) {
    const keep = lim - CLAMP_TRUNC_NOTE.length
    if (keep <= 0) return CLAMP_TRUNC_NOTE.slice(0, lim)
    return text.slice(0, keep) + CLAMP_TRUNC_NOTE
  }

  const head = text.slice(0, markerIdx + REASONING_JSON_MARKER.length)
  const jsonPart = text.slice(markerIdx + REASONING_JSON_MARKER.length)
  if (head.length + jsonPart.length <= lim) return head + jsonPart

  const room = lim - head.length
  if (room <= 0) return text.slice(0, lim)
  if (jsonPart.length <= room) return head + jsonPart

  if (room <= CLAMP_JSON_NOTE.length) {
    if (room >= CLAMP_SHORT_NOTE.length) return head + CLAMP_SHORT_NOTE
    return head.slice(0, lim)
  }
  return head + jsonPart.slice(0, room - CLAMP_JSON_NOTE.length) + CLAMP_JSON_NOTE
}
