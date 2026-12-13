import { withJobScope } from "@/lib/auth/tenant"
import { Prisma, type AgentJob } from "../../generated/prisma/client"

// The DB clock decides ownership. A takeover changes the generation, not the
// billing attempt, the checkpoint sequence, the reservation or the deadline.
const now = Prisma.sql`(clock_timestamp() AT TIME ZONE 'UTC')`
const nextLease = Prisma.sql`LEAST("executionDeadline", ${now} + INTERVAL '30 seconds')`
export const LEASE_RENEW_MS = 8_000

export function claimAgentJob(id: string, executionAttempt?: number, eventSequence?: number, workerGeneration = 0) {
  return withJobScope(id, undefined, async tx => {
    const [job] = await tx.$queryRaw<AgentJob[]>`
      UPDATE "AgentJob"
      SET status = 'running', "workerLeaseUntil" = ${nextLease}, "updatedAt" = ${now}
      WHERE id = ${id} AND status = 'pending' AND "executionDeadline" > ${now}
        AND "workerGeneration" = ${workerGeneration}
        ${executionAttempt === undefined ? Prisma.empty : Prisma.sql`AND "executionAttempt" = ${executionAttempt}`}
        ${eventSequence === undefined ? Prisma.empty : Prisma.sql`AND "eventSequence" = ${eventSequence}`}
      RETURNING *
    `
    return job ?? null
  })
}

export function renewWorkerLease(id: string, attempt: number, generation: number) {
  return withJobScope(id, undefined, async tx => {
    const count = await tx.$executeRaw`
      UPDATE "AgentJob" SET "workerLeaseUntil" = ${nextLease}
      WHERE id = ${id} AND status = 'running' AND "executionAttempt" = ${attempt}
        AND "workerGeneration" = ${generation} AND "workerLeaseUntil" > ${now}
        AND "executionDeadline" > ${now}
    `
    return count === 1
  })
}

export function requeueAbandonedJob(id: string, attempt: number, generation: number) {
  return withJobScope(id, undefined, async tx => {
    const count = await tx.$executeRaw`
      UPDATE "AgentJob"
      SET status = 'pending', "workerLeaseUntil" = NULL, "updatedAt" = ${now},
          "workerGeneration" = "workerGeneration" + 1
      WHERE id = ${id} AND status = 'running' AND "executionAttempt" = ${attempt}
        AND "workerGeneration" = ${generation} AND "workerLeaseUntil" <= ${now}
        AND "executionDeadline" > ${now}
    `
    return count === 1
  })
}

// Acquire after the billing lock where applicable. No other generation may
// commit while we persist a terminal result, an approval, or a step.
export async function lockWorkerLease(
  tx: Prisma.TransactionClient, id: string, attempt: number, generation: number, mode: "write" | "step" | "finalize" = "write",
) {
  const [job] = await tx.$queryRaw<Array<{ id: string }>>`
    SELECT id FROM "AgentJob"
    WHERE id = ${id} AND status = 'running' AND "executionAttempt" = ${attempt}
      AND "workerGeneration" = ${generation} AND "workerLeaseUntil" > ${now}
      AND "executionDeadline" > ${now}
    ${mode === "finalize" ? Prisma.empty : Prisma.sql`AND "pendingResult" IS NULL`}
    ${mode === "step" ? Prisma.sql`FOR SHARE` : Prisma.sql`FOR UPDATE`}
  `
  return Boolean(job)
}
