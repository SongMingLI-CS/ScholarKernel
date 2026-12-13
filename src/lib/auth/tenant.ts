import type { Prisma } from "../../../generated/prisma/client"
import { prisma } from "@/lib/prisma"

type Operation<T> = (tx: Prisma.TransactionClient) => Promise<T>

/**
 * Only pass IDs from the authenticated session or a trusted internal job.
 * A personal organization always has the same id as its owning user. For
 * team selection use withOrganization instead: membership and role are required.
 * SET LOCAL must run on the very same connection as the protected queries.
 */
export async function withPersonalOrganization<T>(userId: string, run: Operation<T>): Promise<T> {
  if (!userId) throw new Error("MissingTenant")
  return prisma.$transaction(async tx => {
    await tx.$queryRaw`SELECT set_config('app.current_org_id', ${userId}, true),
                             set_config('app.current_actor_id', ${userId}, true)`
    return run(tx)
  })
}

/**
 * A Web request always supplies the authenticated owner, including every
 * stream poll. Only a worker may resolve a queue id through the metadata view.
 * Never trust a tenant in Redis or hold a transaction while running a model.
 */
export async function withJobScope<T>(jobId: string, userId: string | undefined, run: Operation<T>): Promise<T> {
  if (userId !== undefined) return withPersonalOrganization(userId, run)
  return prisma.$transaction(async tx => {
    // A deleted/unknown job maps to the empty scope, yielding no rows.
    await tx.$queryRaw`SELECT set_config('app.current_org_id', COALESCE((
      SELECT "organizationId" FROM "sk_agent_queue" WHERE id = ${jobId}
    ), ''), true)`
    return run(tx)
  })
}
