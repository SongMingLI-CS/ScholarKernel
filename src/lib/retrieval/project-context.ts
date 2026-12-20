import { isDirectChatInput } from "@/lib/agent/planner"
import type { AcademicSearchHit } from "@/lib/tools/search-tool"

const MAX_PAPERS = 16
const MAX_CHARS = 6000
const MAX_ESTIMATED_TOKENS = 3072

/** The planner's broad "help" regexp alone would also match topical questions. */
export function projectLookupLimit(query: string) {
  const text = query.trim()
  const social = /^(?:你好|您好|在吗|在么|hi|hello|hey|早上好|中午好|晚上好|哈喽|嗨|你是谁|你是什么|哪个模型|什么模型|who\s+are\s+you|你能做什么|你有什么功能|怎么用|如何使用|有哪些功能|功能列表|help|帮助|谢谢|多谢|感谢|好的|ok|okay|明白了|收到|再见|bye)[\s!！.。,，~～?？]*$/i
  if (isDirectChatInput(text) && social.test(text)) return 0
  return /对比|比较|综述|回顾|调研|多篇|\b(?:compare|comparison|survey|review)\b/i.test(text) ? MAX_PAPERS : 8
}

// A prompt-sizing heuristic only, not model usage or billable tokens.
// Budget 3 ASCII characters or one non-ASCII character per token.
export function estimateEvidenceTokens(text: string) {
  return Math.ceil((text.length + 2 * (text.match(/[^\x00-\x7f]/g)?.length ?? 0)) / 3)
}

function clip(text: string, chars: number) {
  return text.slice(0, chars).replace(/[\ud800-\udbff]$/, "")
}

/** Retain a ranked prefix with its original IDs and metadata. Never cite a dropped passage. */
export function projectEvidence(hits: AcademicSearchHit[], heading = "项目文献证据（仅供引用）") {
  const sources: AcademicSearchHit[] = []
  let content = ""
  for (const hit of hits.slice(0, MAX_PAPERS)) {
    const prefix = content ? "\n" : heading + "\n"
    const line = prefix + "[" + hit.source_id + "] " + clip(hit.title, 160) + " " + clip(hit.snippet ?? "", 600)
    if (content.length + line.length > MAX_CHARS || estimateEvidenceTokens(content + line) > MAX_ESTIMATED_TOKENS) break
    sources.push(hit)
    content += line
  }
  return { sources, content, estimatedTokens: estimateEvidenceTokens(content) }
}
