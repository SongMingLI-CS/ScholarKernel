import { withPersonalOrganization } from "@/lib/auth/tenant"
import { billingSnapshot, type BillingFields } from "./quota-gate"
import { ensureUserBilling } from "./token-audit"

export type MeasurementState = "confirmed" | "estimated" | "review" | "legacy"
export type AttemptMetric = {
  executionAttempt: number | null
  usageMicroUsd: string | null
  settledMicroUsd: string | null
  measurementState: MeasurementState
  unconfirmedCalls: number
  modelCount: number
}
export type RecentJobMetric = {
  jobId: string
  ttftMs: number | null
  costUsd: number
  modelUsed: string
  createdAt: string
  usageMicroUsd: string | null
  settledMicroUsd: string | null
  settledAttemptCount: number
  attemptCount: number
  modelCount: number
  measurementState: MeasurementState
  unconfirmedCalls: number
  attempts: AttemptMetric[]
}

export type BillingMetricsPayload = ReturnType<typeof billingSnapshot> & {
  recentJobs: RecentJobMetric[]
  unconfirmedCalls: number
}

type MetricRow = {
  jobId: string; executionAttempt: number | null; createdAt: Date
  ttftMs: number | null; latestModel: string; models: string[]
  unconfirmedCalls: number
  usage: string | null; charged: string | null; state: MeasurementState; oldUsd: number
}

function sumKnown(values: (string | null)[]) {
  if (values.some(v => v == null)) return null
  return values.reduce((sum, value) => sum + BigInt(value!), 0n).toString()
}

export function recentJobMetrics(rows: MetricRow[]): RecentJobMetric[] {
  const byJob = new Map<string, MetricRow[]>()
  for (const row of rows) {
    const group = byJob.get(row.jobId) ?? []
    group.push(row)
    byJob.set(row.jobId, group)
  }
  return [...byJob.values()].map(group => {
    const first = group[0]
    const times = group.flatMap(r => r.ttftMs == null ? [] : [r.ttftMs])
    const usageMicroUsd = sumKnown(group.map(r => r.usage))
    const settled = group.flatMap(row => row.charged == null ? [] : [row.charged])
    const attempts = group.map(r => ({
      executionAttempt: r.executionAttempt, usageMicroUsd: r.usage, settledMicroUsd: r.charged,
      measurementState: r.state, unconfirmedCalls: r.unconfirmedCalls, modelCount: r.models.length,
    })).sort((a, b) => (a.executionAttempt ?? 0) - (b.executionAttempt ?? 0))
    const priority: MeasurementState[] = ["review", "legacy", "estimated", "confirmed"]
    return {
      jobId: first.jobId, ttftMs: times.length ? Math.min(...times) : null,
      costUsd: usageMicroUsd == null ? group.reduce((sum, row) => sum + row.oldUsd, 0) : Number(usageMicroUsd) / 1_000_000,
      modelUsed: first.latestModel, createdAt: first.createdAt.toISOString(),
      usageMicroUsd, settledMicroUsd: settled.length ? sumKnown(settled) : null,
      settledAttemptCount: settled.length,
      unconfirmedCalls: group.reduce((sum, row) => sum + row.unconfirmedCalls, 0),
      attemptCount: attempts.length, modelCount: new Set(group.flatMap(r => r.models)).size,
      measurementState: priority.find(s => group.some(r => r.state === s)) ?? "review",
      attempts,
    }
  })
}

export async function getUserBillingMetrics(userId: string): Promise<BillingMetricsPayload> {
  // One statement for the three most recently metered jobs, *all* their audit rows, and the
  // corresponding ledger. Aggregate both sides separately to avoid multiplying late charges.
  // The account, global count and per-attempt badges share one snapshot. A tenant
  // with only open calls still gets one totals row, but no invented "recent" metered job.
  type ReportRow = (MetricRow | { jobId: null }) & BillingFields & { totalOpen: number }
  const read = () => withPersonalOrganization(userId, tx => tx.$queryRaw<ReportRow[]>`
      WITH recent AS (
        SELECT "jobId", max("createdAt") AS last_at
        FROM "TokenAuditLog" WHERE "userId" = ${userId} AND "jobId" IS NOT NULL AND "jobId" <> ''
        GROUP BY "jobId" ORDER BY last_at DESC, "jobId" ASC LIMIT 3
      ), pending AS (
        -- EXCEPT handles nullable legacy keys and retains receipts bound to the wrong attempt.
        SELECT id, "jobId", "executionAttempt", model FROM "ProviderCall" WHERE "userId" = ${userId}
        EXCEPT
        SELECT "callId", "jobId", "executionAttempt", "modelUsed" FROM "TokenAuditLog"
        WHERE "userId" = ${userId} AND "callId" IS NOT NULL
      ), entries AS (
        SELECT a."jobId", a."executionAttempt", a.id, a."createdAt", a."ttftMs", a."modelUsed",
               a."calculatedCost", a."estimatedCostMicroUsd", a."calculatedCostMicroUsd",
               a.measurement, a."priceVersion", false AS unresolved
        FROM "TokenAuditLog" a JOIN recent r ON r."jobId" = a."jobId"
        WHERE a."userId" = ${userId}
        UNION ALL
        SELECT c."jobId", c."executionAttempt", c.id, NULL, NULL, c.model,
               0, NULL, NULL, 'missing', NULL, true
        FROM pending c JOIN recent r ON r."jobId" = c."jobId"
      ), measured AS (
        SELECT a."jobId", a."executionAttempt", max(a."createdAt") AS "createdAt",
               (count(*) FILTER (WHERE a.unresolved))::integer AS "unconfirmedCalls",
          min(a."ttftMs") AS "ttftMs",
          (array_agg(a."modelUsed" ORDER BY a."createdAt" DESC NULLS LAST, a.id DESC))[1] AS "latestModel",
          array_agg(DISTINCT a."modelUsed") AS models,
          sum(a."calculatedCost") AS "oldUsd",
          CASE WHEN bool_or(a.measurement IS NULL OR a.measurement IN ('missing','invalid')) THEN NULL
               ELSE sum(COALESCE(a."estimatedCostMicroUsd", a."calculatedCostMicroUsd"))::text END AS usage,
          CASE WHEN bool_or(a.measurement IN ('missing','invalid','partial')) THEN 'review'
               WHEN bool_or(a.measurement IS NULL OR a."priceVersion" IS NULL) THEN 'legacy'
               WHEN bool_or(a."estimatedCostMicroUsd" IS NOT NULL OR a.measurement = 'derived') THEN 'estimated'
               ELSE 'confirmed' END AS state
        FROM entries a GROUP BY a."jobId", a."executionAttempt"
      ), paid AS (
        SELECT l."jobId", l."executionAttempt",
          CASE WHEN bool_or(l."heldDeltaMicroUsd" < 0) THEN (-sum(l."amountMicroUsd"))::text END AS charged
        FROM "BillingLedger" l JOIN recent r ON r."jobId" = l."jobId"
        WHERE l."userId" = ${userId} AND l.type IN ('settle','refund','expire')
        GROUP BY l."jobId", l."executionAttempt"
      )
      SELECT m.*, p.charged, totals."totalOpen", b."tokenQuota", b."tokenUsed", b."totalSpent",
             b."balanceMicroUsd", b."heldMicroUsd", b."planTier", b."billingMode", b."cycleResetAt"
      FROM (SELECT count(*)::integer AS "totalOpen" FROM pending) totals
      JOIN "UserBilling" b ON b."userId" = ${userId}
      LEFT JOIN measured m ON true
      LEFT JOIN recent r ON r."jobId" = m."jobId"
      LEFT JOIN paid p ON p."jobId" = m."jobId" AND p."executionAttempt" = m."executionAttempt"
      ORDER BY r.last_at DESC, m."jobId", m."createdAt" DESC NULLS LAST, m."executionAttempt" DESC NULLS LAST
    `)
  let rows = await read()
  if (!rows.length) {
    // Only the first visit needs initialization. Never mix that earlier
    // account read with a later snapshot of the ledger.
    await ensureUserBilling(userId)
    rows = await read()
    if (!rows.length) throw new Error("BillingAccountUnavailable")
  }
  const measured = rows.filter(row => row.jobId !== null)
  return { ...billingSnapshot(rows[0]), recentJobs: recentJobMetrics(measured), unconfirmedCalls: rows[0].totalOpen }
}
