import { z } from "zod"
import { TaskListSchema, isLikelyLocalProjectPath } from "@/lib/agent/planner"
import { normalizeWorkflowNodes } from "@/lib/agent/workflow-node-guard"
import { citationBody } from "@/lib/reference-sections"
import { citationChecks } from "@/lib/tools/citation-verifier"

const targets = { citation: 0.98, planner: 0.99, peerReview: 0.98 }
const operations = ["citation", "planner", "peerReview"] as const
const languages = ["zh", "en"] as const
const nonempty = z.string().trim().min(1)
const label = z.string().regex(/^[a-zA-Z0-9_.:/-]{1,150}$/)
const auditSchema = z.object({
  reviewedAll: z.boolean(),
  sources: z.array(z.object({
    source_id: z.string().regex(/^[1-9]\d*$/), title: nonempty, url: nonempty, doi: nonempty.optional(),
  }).strict()),
  references: z.array(z.object({ key: nonempty, locator: nonempty, supported: z.boolean() }).strict()),
}).strict()
const base = z.object({
  id: label, environment: z.enum(["staging", "production"]), release: label, model: label,
  at: z.string().datetime({ offset: true }), language: z.enum(languages), operation: z.enum(operations),
  paperSha256: z.string().regex(/^[0-9a-f]{64}$/), durationMs: z.number().positive().finite(),
})
const sampleSchema = z.discriminatedUnion("outcome", [
  base.extend({ outcome: z.literal("ok"), output: z.string(), audit: auditSchema.optional() }).strict(),
  base.extend({ outcome: z.enum(["error", "timeout"]) }).strict(),
])
type Sample = z.infer<typeof sampleSchema>

/** No production recovery, repair, coercion of node types or fallback nodes. */
export function validPlan(output: string) {
  let raw
  try { raw = JSON.parse(output) } catch { return false }
  const tasks = TaskListSchema.safeParse(Array.isArray(raw) ? raw : raw?.tasks)
  if (!tasks.success) return false
  const nodes = normalizeWorkflowNodes(tasks.data)
  return !!nodes && nodes.every(node => {
    if (node.status !== "pending" || node.metadata?.fallback) return false
    const input = node.input as Record<string, unknown> | undefined
    if (node.type === "research") {
      return [input?.search_query, input?.query].some(q => typeof q === "string" && !!q.trim())
    }
    if (node.type === "read_file") {
      if (typeof input?.path !== "string") return false
      const path = input.path.trim().replaceAll("\\", "/")
      return !/^(?:\/|[a-z]+:)/i.test(path) && !path.split("/").includes("..") && isLikelyLocalProjectPath(path)
    }
    return true
  })
}

export function completeReview(output: string) {
  const sections = new Map<string, string[]>()
  let current: string[] | undefined
  let fence = ""
  for (const line of output.split(/\r?\n/)) {
    const marker = line.trim().match(/^(?:\x60{3,}|~{3,})/)?.[0]
    if (marker) {
      if (!fence) fence = marker
      else if (marker.startsWith(fence)) fence = ""
      continue
    }
    if (fence) continue
    const heading = line.match(/^##\s+(.+)$/)
    if (heading) {
      const key = heading[1].trim().toLowerCase()
      if (sections.has(key)) return false
      current = []
      sections.set(key, current)
    } else {
      current?.push(line)
    }
  }
  const body = (key: string) => sections.get(key)?.join(" ").replaceAll("**", "").trim() ?? ""
  const score = body("score").match(/^(?:10|[1-9])(?:\s*\/\s*10)?(?=[\s:：，,。.;；(-]|$)(.*)$/u)
  return ["summary", "strengths", "weaknesses"].every(key => /\p{L}/u.test(body(key))) &&
    !!score && !/^\s*[./]\s*\d/.test(score[1]) && /\p{L}/u.test(score[1]) &&
    /^(?:(?:strong|borderline)\s+)?(?:accept|reject)[.!。]?$/i.test(body("final recommendation"))
}

function citationAudit(sample: Sample) {
  if (sample.outcome !== "ok") return { checked: 0, supported: 0 }
  const { audit } = sample
  const checked = citationChecks(citationBody(sample.output), audit?.sources ?? [])
  const reviews = new Map(audit?.references.map(item => [item.key, item]))
  const complete = audit?.reviewedAll && new Set(audit.sources.map(s => s.source_id)).size === audit.sources.length &&
    checked.size === reviews.size && reviews.size === audit.references.length
  const supported = complete ? [...checked].filter(([key, matched]) => matched && reviews.get(key)?.supported).length : 0
  return { checked: checked.size, supported }
}

function checkNonCitation(sample: Sample) {
  if (sample.outcome !== "ok") return false
  if (sample.operation === "planner") return validPlan(sample.output)
  return completeReview(sample.output)
}

export function nearestP95(ms: number[]) {
  return ms.length ? [...ms].sort((a, b) => a - b)[Math.ceil(ms.length * 0.95) - 1] : null
}

export function evaluateSamples(rows: unknown[]) {
  if (!rows.length) throw new Error("Empty capture")
  const ids = new Set<string>()
  const samples = rows.map((row, i) => {
    const parsed = sampleSchema.safeParse(row)
    if (!parsed.success) throw new Error("Invalid capture row " + (i + 1))
    const sample = parsed.data
    if (ids.has(sample.id)) throw new Error("Duplicate attempt at row " + (i + 1))
    ids.add(sample.id)
    return sample
  })
  const { release, environment } = samples[0]
  if (samples.some(s => s.release !== release || s.environment !== environment)) throw new Error("Mixed deployment")
  const groups = operations.flatMap(operation => {
    const cohort = samples.filter(s => s.operation === operation)
    const model = cohort[0]?.model ?? null
    if (cohort.some(s => s.model !== model)) throw new Error("Mixed model for " + operation)
    return languages.map(language => {
      const attempts = cohort.filter(s => s.language === language)
      const total = attempts.length
      const audits = operation === "citation" ? attempts.map(citationAudit) : null
      const passed = audits ? audits.filter(a => a.checked > 0 && a.checked === a.supported).length :
        attempts.filter(checkNonCitation).length
      const checked = audits?.reduce((n, a) => n + a.checked, 0) ?? 0
      const supported = audits?.reduce((n, a) => n + a.supported, 0) ?? 0
      const citations = audits ? { checked, supported, rate: checked ? supported / checked : null } : undefined
      const papers = new Set(attempts.map(s => s.paperSha256)).size
      const rate = total ? passed / total : null
      const target = targets[operation]
      const meetsTarget = rate !== null && rate >= target && (!citations || (citations.rate ?? 0) >= target)
      return {
        operation, language, model, total, papers, passed, target, rate, citations,
        errors: attempts.filter(s => s.outcome === "error").length,
        timeouts: attempts.filter(s => s.outcome === "timeout").length,
        p95Ms: nearestP95(attempts.map(s => s.durationMs)),
        status: total < 100 || papers < 2 ? "insufficient" : meetsTarget ? "passed" : "failed",
      }
    })
  })
  const timestamps = samples.map(s => Date.parse(s.at)).sort((a, b) => a - b)
  return {
    suite: "Model capture replay (operator-supplied provenance)", environment, release,
    first: new Date(timestamps[0]).toISOString(), last: new Date(timestamps[timestamps.length - 1]).toISOString(),
    groups, status: groups.some(g => g.status === "failed") ? "failed" :
      groups.some(g => g.status === "insufficient") ? "insufficient" : "passed",
  }
}
