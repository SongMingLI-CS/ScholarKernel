import { z } from "zod"
import { Prisma, type AgentJobStatus } from "../../generated/prisma/client"
import { jobProviders } from "./agent-job-input"
import { canResumeFailure } from "./agent-job-errors"
import { reservationFor } from "./billing/reservation"

type Page = {
  userId: string
  conversationId: string
  hosted: boolean
  assistant?: string
  cursor?: string
  status?: AgentJobStatus
  recoverable?: boolean
}

type Receipt = {
  id: string
  status: AgentJobStatus
  executionAttempt: number
  attemptStartSequence: number
  eventSequence: number
  assistantMessageId: string
  providerId: typeof jobProviders[number]
  model: string
  errorMessage: string | null
  quote: unknown
}

const quoteFields = z.object({
  input: z.string(),
  chatHistory: z.array(z.object({ role: z.enum(["user", "assistant", "system"]), content: z.string() })).max(40).nullish(),
  inference: z.object({ maxTokens: z.number().int().min(1).max(128_000).optional() }).nullish(),
})

// Always join the live assistant *before* applying the page boundary. A cleared
// or mismatched message must not displace a recoverable receipt or serve as a cursor.
function visibleJobs({ userId, conversationId, assistant }: Page, filter: Prisma.Sql) {
  // Project only keys first. JSON extraction in a join under RLS can turn even a
  // unique message lookup into repeated scans over the entire conversation.
  return Prisma.sql`
    WITH targets AS MATERIALIZED (
      SELECT j.id, j."createdAt", COALESCE(j."assistantMessageId", j."runConfig"->>'assistantMessageId') AS assistant
      FROM "AgentJob" j
      WHERE j."userId" = ${userId} AND j."executionDeadline" IS NOT NULL
        AND (j."conversationId" = ${conversationId} OR (
          j."conversationId" IS NULL AND j."runConfig"->'conversationId' = to_jsonb(${conversationId}::text)
          AND jsonb_typeof(j."runConfig"->'assistantMessageId') = 'string'))
        AND j.provider->>'providerId' IN (${Prisma.join([...jobProviders])})
        AND jsonb_typeof(j.provider->'model') = 'string' AND length(trim(j.provider->>'model')) BETWEEN 1 AND 200
        ${filter}
    )
    SELECT t.id, t."createdAt", t.assistant
    FROM targets t JOIN "Message" m ON m.id = t.assistant
      AND m."conversationId" = ${conversationId} AND m.role = 'assistant'
    ${assistant ? Prisma.sql`WHERE m.id = ${assistant}` : Prisma.empty}
    ORDER BY t."createdAt" DESC, t.id DESC LIMIT 21`
}

// The caller verifies conversation ownership in the same personal transaction.
// Keyset order stays stable when the worker updates status, attempts or heartbeats.
export async function conversationJobPage(tx: Prisma.TransactionClient, page: Page) {
  let boundary = Prisma.empty
  if (page.cursor) {
    const [pivot] = await tx.$queryRaw<{ createdAt: Date }[]>(
      visibleJobs(page, Prisma.sql`AND j.id = ${page.cursor}`),
    )
    if (!pivot) return null
    boundary = Prisma.sql`AND (j."createdAt", j.id) < (${pivot.createdAt}::timestamp, ${page.cursor})`
  }
  const state = page.status ? Prisma.sql`AND j.status = ${page.status}::"AgentJobStatus"`
    : page.recoverable ? Prisma.sql`AND j.status IN ('pending','running','waiting_approval','error')` : Prisma.empty
  // Keep history, prompts and the execution plan out of ordinary reads. Only a
  // Hosted failure requires a private calculation of next-attempt terms.
  const quote = page.hosted ? Prisma.sql`CASE WHEN j.status = 'error' THEN jsonb_build_object(
    'input', j.input, 'chatHistory', j."runConfig"->'chatHistory', 'inference', j."runConfig"->'inference') END`
    : Prisma.sql`NULL::jsonb`
  const rows = await tx.$queryRaw<Receipt[]>`
    WITH visible AS MATERIALIZED (${visibleJobs(page, Prisma.sql`${boundary} ${state}`)})
    SELECT j.id, j.status::text AS status, j."executionAttempt", j."attemptStartSequence", j."eventSequence",
      j."errorMessage", v.assistant AS "assistantMessageId", j.provider->>'providerId' AS "providerId",
      j.provider->>'model' AS model, ${quote} AS quote
    FROM visible v JOIN "AgentJob" j ON j.id = v.id AND j."userId" = ${page.userId}
    ORDER BY v."createdAt" DESC, v.id DESC`
  const items = rows.slice(0, 20).map(row => {
    const provider = { providerId: row.providerId, model: row.model }
    const resumable = row.status === "error" && canResumeFailure(row.errorMessage)
    const fields = page.hosted && resumable ? quoteFields.safeParse(row.quote).data : undefined
    const reservation = fields ? reservationFor(fields.input, provider, {
      chatHistory: fields.chatHistory ?? undefined, inference: fields.inference ?? undefined,
    }, row.executionAttempt + 1) : undefined
    return {
      jobId: row.id, provider, assistantMessageId: row.assistantMessageId, attempt: row.executionAttempt, reservation,
      afterSeq: row.attemptStartSequence, eventSequence: row.eventSequence, status: row.status,
      canResume: resumable && (!page.hosted || !!reservation),
    }
  })
  return { items, nextCursor: rows.length > 20 ? rows[19].id : null }
}
