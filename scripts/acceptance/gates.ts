import { z } from "zod"
import { recoveryCount, compatibilityCount } from "./recovery"

const count = z.number().int().nonnegative().safe()
const positive = count.min(1)
const ms = z.number().finite().positive()
const utc = z.string().datetime()
const git = z.string().regex(/^[0-9a-f]{40}$/)
const digest = z.string().regex(/^sha256:[0-9a-f]{64}$/)
const reference = z.string().regex(/^[A-Za-z0-9][A-Za-z0-9_.:-]{2,127}$/)
const binding = z.object({ revision: git, releaseId: digest })
const images = z.object({ web: digest, worker: digest, migrate: digest })
const pass = z.literal(true)
const freshFor = 24 * 60 * 60 * 1000

export const planSchema = binding.extend({
  schema: z.literal("scholarkernel.release/v1"), status: z.literal("planned"), migrationCount: positive,
})
export type Plan = z.infer<typeof planSchema>
export const stages = ["candidate", "canary", "promote"] as const
export type Stage = typeof stages[number]
const ciSchema = binding.extend({
  schema: z.literal("scholarkernel.ci/v1"), source: z.literal("github-actions"),
  run: z.string().regex(/^[1-9]\d*$/), completedAt: utc,
  ordinary: positive, restricted: positive, files: positive, academic: positive, recovery: z.literal(recoveryCount),
  compatibility: z.literal(compatibilityCount), handoff: z.literal(1),
  checks: z.object({ lint: pass, types: pass, build: pass, migrations: pass, retrieval: pass }),
})
const rehearsalSchema = binding.extend({
  schema: z.literal("scholarkernel.rehearsal/v1"), status: z.literal("passed"), completedAt: utc, images,
  checks: z.object({ images: pass, splitRoles: pass, restore: pass, webFailover: pass, workerRecovery: pass }),
})
const policySchema = binding.extend({
  schema: z.literal("scholarkernel.policy/v1"), approval: reference, approvedAt: utc,
  rollbackRevision: git, minRequests: positive, minDurationMs: positive,
  maxErrorRate: z.number().min(0).lt(1), maxAgentP95Ms: ms, maxRpoMs: count, maxRtoMs: positive,
}).strict()
const windowSchema = binding.extend({
  schema: z.literal("scholarkernel.window/v1"), environment: z.enum(["staging", "production"]),
  policySha256: digest, images: images.strict(), start: utc, end: utc, requests: positive, errors: count,
  rollbackRevision: git, rpoMs: count, rtoMs: positive,
  // Opaque, independently reviewed evidence references. Never include credentials or raw logs.
  verified: z.object({
    browser: reference, providers: reference, iam: reference, retention: reference, telemetry: reference,
    queue: reference, backup: reference, restore: reference, rollback: reference, review: reference,
  }).strict(),
}).strict()
const targets = { citation: 0.98, planner: 0.99, peerReview: 0.98 }
const replaySchema = z.object({
  suite: z.literal("Model capture replay (operator-supplied provenance)"),
  release: git, environment: z.enum(["staging", "production"]), first: utc, last: utc,
  status: z.literal("passed"), groups: z.array(z.object({
    operation: z.enum(["citation", "planner", "peerReview"]), language: z.enum(["en", "zh"]),
    model: z.string().trim().min(1), total: count.min(100), passed: positive, papers: count.min(2),
    errors: count, timeouts: count, rate: z.number(), target: z.number(), p95Ms: ms,
    citations: z.object({ checked: positive, supported: positive, rate: z.number() }).optional(),
    status: z.literal("passed"),
  })).length(6),
}).superRefine(({ groups }, ctx) => {
  const keys = new Set<string>()
  const models = new Map<string, string>()
  for (const g of groups) {
    const key = g.operation + ":" + g.language
    const target = targets[g.operation]
    const c = g.citations
    if (keys.has(key) || (models.has(g.operation) && models.get(g.operation) !== g.model) ||
        g.papers > g.total || g.passed + g.errors + g.timeouts > g.total ||
        g.rate !== g.passed / g.total || g.target !== target || g.rate < target ||
        (g.operation === "citation" && (!c || c.supported < g.passed || c.supported > c.checked ||
          c.rate !== c.supported / c.checked || c.rate < target))) {
      ctx.addIssue({ code: "custom", message: "Cohort invalid" })
    }
    keys.add(key)
    models.set(g.operation, g.model)
  }
})

type Evidence = { value: unknown; sha256: string }
type Reader = (file: string) => Evidence | undefined
type Gate = { file: string; status: "missing" | "invalid" | "mismatch" | "passed" }

/** Pure policy; a local green run cannot stand in for a hosted CI or Docker rehearsal. */
export function checkRelease(plan: Plan, stage: Stage, read: Reader, now = Date.now()) {
  const gates: Gate[] = []
  const current = (x: z.infer<typeof binding>) => x.revision === plan.revision && x.releaseId === plan.releaseId
  const fresh = (value: string) => Date.parse(value) <= now && Date.parse(value) >= now - freshFor
  function check<T>(file: string, schema: z.ZodType<T>, matches: (x: T) => boolean) {
    const input = read(file)
    const parsed = schema.safeParse(input?.value)
    const status = !input ? "missing" : !parsed.success ? "invalid" : !matches(parsed.data) ? "mismatch" : "passed"
    gates.push({ file, status })
    if (parsed.success && input && status === "passed") return { data: parsed.data, sha256: input.sha256 }
  }
  check("ci.json", ciSchema, r => current(r) && fresh(r.completedAt))
  const drill = check("rehearsal.json", rehearsalSchema, r => current(r) && fresh(r.completedAt) &&
    new Set(Object.values(r.images)).size === 3)?.data
  if (stage !== "candidate") {
    const policy = check("policy.json", policySchema, r => current(r) && r.rollbackRevision !== plan.revision &&
      Date.parse(r.approvedAt) <= now)
    let priorEnd = drill ? Date.parse(drill.completedAt) : Infinity
    for (const env of stage === "promote" ? ["staging", "production"] : ["staging"]) {
      const win = check(env + ".json", windowSchema, r => {
        if (!policy || !drill) return false
        const p = policy.data
        return current(r) && r.environment === env && r.policySha256 === policy.sha256 &&
          r.rollbackRevision === p.rollbackRevision && r.images.web === drill.images.web &&
          r.images.worker === drill.images.worker && r.images.migrate === drill.images.migrate &&
          fresh(r.start) && fresh(r.end) && Date.parse(r.start) >= Math.max(priorEnd, Date.parse(p.approvedAt)) &&
          Date.parse(r.end) - Date.parse(r.start) >= p.minDurationMs && r.requests >= p.minRequests &&
          r.errors / r.requests <= p.maxErrorRate && r.rpoMs <= p.maxRpoMs && r.rtoMs <= p.maxRtoMs
      })?.data
      priorEnd = win ? Date.parse(win.end) : Infinity
      check(env + "-replay.json", replaySchema, r => !!win && !!policy &&
        r.release === plan.revision && r.environment === env &&
        Date.parse(win.start) <= Date.parse(r.first) && Date.parse(r.first) <= Date.parse(r.last) &&
        Date.parse(r.last) <= Date.parse(win.end) && r.groups.every(g => g.p95Ms <= policy.data.maxAgentP95Ms))
    }
  }
  const blocked = gates.some(g => g.status !== "passed")
  return {
    schema: "scholarkernel.acceptance/v1", revision: plan.revision, releaseId: plan.releaseId,
    stage, decision: blocked ? "blocked" : "eligible-for-review", gates,
    // Deliberately not a deployment authorization: verify evidence origin and approvals separately.
    deployed: false,
  }
}
