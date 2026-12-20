import type { LibraryHit } from "./hybrid-search"

export const comparisonFields = ["method", "dataset", "metric", "limitation"] as const
type Field = typeof comparisonFields[number]
export const comparisonLabels: Record<Field, string> = {
  method: "方法", dataset: "数据集", metric: "指标", limitation: "局限",
}

export type ComparisonPassage = {
  text: string; chunkId: string; page: number | null; pageBasis?: string | null; sectionTitle: string | null
}
export type ComparisonQuote = ComparisonPassage & { start: number; end: number }
export type Comparison = Partial<Record<Field, ComparisonQuote>>

const cues: Record<Field, RegExp> = {
  method: /(?:本文|本研究|我们)(?:提出|设计|采用|构建|引入)|(?:方法|模型|算法|架构)\s*[:：]|\bwe (?:propose|present|introduce|develop|design|use|apply|train)\b|\b(?:method(?:ology)?|model|framework|approach|architecture)\s*[:：]|\b(?:dual|bi|cross)[ -]encoder (?:framework|model|architecture)\b/i,
  dataset: /数据集|语料库|实验数据为|样本库|\b(?:data\s*sets?|corpus|corpora|benchmarks?|train(?:ed)? on|evaluat(?:e|ed|ion) on|test(?:ed)? on)\b/i,
  metric: /准确率|正确率|召回率|精确率|命中率|精度|得分|指标\s*[:：]|F1值|\b(?:F[- ]?1|accuracy|precision|recall|MRR|MAP@|nDCG|BLEU|ROUGE|AUC|RMSE|MAE|perplexity|exact match|metrics?[:：])(?:\b|@|\d)/i,
  limitation: /局限|不足之处|仍(?:然)?(?:无法|存在|不能|难以)|未能|受限于|存在.{0,12}差距|有.{0,8}明显的差距|性能.{0,5}下降|\b(?:limitations?|limited to|fails? to|unable to|cannot|struggles? (?:on|with|to)|does not generalize|underperforms?|with the exception of)\b/i,
}
const headings: Record<Field, RegExp> = {
  method: /^(?:methods?|methodology|方法|研究方法)$/i,
  dataset: /^(?:data\s*sets?|corpus|数据集|实验数据)$/i,
  metric: /^(?:evaluation metrics|metrics|评估指标|评价指标)$/i,
  limitation: /^(?:limitations?|局限性?|研究不足)$/i,
}

/**
 * A conservative, extractive aid, NOT an inference about the paper as a whole.
 * All offsets are UTF-16 indices in the original indexed chunk. Never splice
 * sentences together, fill missing cells from a different paper, or infer scores.
 */
export function extractComparison(passages: ComparisonPassage[]): Comparison {
  const fields: Comparison = {}
  const scores: Partial<Record<Field, number>> = {}
  for (const passage of passages) {
    const section = passage.sectionTitle?.replace(/^[#\d.\s]+/, "").trim() ?? ""
    if (/^(?:references|bibliography|参考文献)$/i.test(section)) continue
    let offset = 0
    // Don't split a decimal or the period inside a DOI.
    for (const part of passage.text.split(/(?<=[。！？；;!?]|(?<!\bvs|\be\.g|\bi\.e|\bet al)\.(?=\s|$))|(?<=\n)/iu)) {
      const text = part.trim()
      const start = offset + part.indexOf(text)
      offset += part.length
      if (text.length < 4 || text.length > 600 || /[:：?？]$/.test(text) ||
          comparisonFields.some(key => headings[key].test(text))) continue
      // PDF.js can split a Chinese word into separate text items or hyphenate at a line break.
      const normalized = text.replace(/(?<=\p{Script=Han})\s+(?=\p{Script=Han})/gu, "").replace(/-\s+(?=[a-z])/g, "-")
      for (const key of comparisonFields) {
        const direct = cues[key].test(normalized)
        const heading = headings[key].test(section)
        if (!direct && !heading) continue
        // A metric name alone is weaker than a measured value (ignore the digit in F1).
        const measured = key === "metric" && /(?:^|[^\w@])\d+(?:[.,]\d+)?(?:%|％|\b|[^\d])/u.test(text)
        const specific = (key === "metric" && /\d\s*[%％]/.test(normalized)) ||
          (key === "dataset" && /实验数据为|(?:use|evaluate|train|test)\b.{0,50}data\s*sets?\b/i.test(normalized)) ||
          (key === "limitation" && /明显的差距|局限|limitations?\b/i.test(normalized))
        const score = (direct ? 2 : 0) + (heading ? 1 : 0) + (measured ? 2 : 0) + (specific ? 1 : 0)
        if (score <= (scores[key] ?? 0)) continue
        scores[key] = score
        fields[key] = { ...passage, text, start, end: start + text.length }
      }
    }
  }
  return fields
}

export function quoteLocation(quote: Pick<ComparisonQuote, "page" | "pageBasis" | "sectionTitle">) {
  const known = quote.pageBasis === "pdfjs" || quote.pageBasis === "external"
  const label = quote.page && Number.isSafeInteger(quote.page) && quote.page > 0 && (known || quote.pageBasis === "estimated" || quote.pageBasis === "line_match")
    ? (known ? "第 " : "约第 ") + quote.page + " 页" : ""
  return [quote.sectionTitle, label].filter(Boolean).join(" · ")
}

type Evidence = Pick<LibraryHit, "title" | "source_id" | "snippet" | "page" | "pageBasis" | "sectionTitle" | "comparison">
function cell(text: string) {
  return text.replace(/\s+/g, " ").trim().replaceAll("&", "&amp;")
    .replace(/[\\|\[\]*_\x60]/g, "\\$&").replaceAll("<", "&lt;").replaceAll(">", "&gt;")
}

/** Keep the original hit and the locator for each separate comparison quote. */
export function comparisonTable(hits: Evidence[]) {
  const header = ["编号", "文献", ...comparisonFields.map(key => comparisonLabels[key]), "首条命中位置", "原文摘录"]
  const row = (values: string[]) => "| " + values.join(" | ") + " |"
  return [
    row(header), row(header.map(() => "---")),
    ...hits.map(hit => {
      const fields = hit.comparison ?? extractComparison([{
        text: hit.snippet, chunkId: "", page: hit.page, pageBasis: hit.pageBasis, sectionTitle: hit.sectionTitle,
      }])
      const values = comparisonFields.map(key => {
        const quote = fields[key]
        if (!quote) return "未检出"
        const location = quoteLocation(quote)
        return cell(quote.text) + (location ? "（" + cell(location) + "）" : "")
      })
      return row(["[" + cell(hit.source_id) + "]", cell(hit.title), ...values, cell(quoteLocation(hit)), cell(hit.snippet)])
    }),
  ].join("\n")
}
