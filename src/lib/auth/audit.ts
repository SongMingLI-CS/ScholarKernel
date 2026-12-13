import type { Prisma } from "../../../generated/prisma/client"
import { resolveClientIp } from "@/lib/rate-limit"
import { sanitizeAgentErrorText } from "@/lib/agent-job-errors"

export async function audit(
  tx: Prisma.TransactionClient,
  entry: Pick<Prisma.AuditLogCreateInput, "orgId" | "actorId" | "action" | "resourceType" | "resourceId" | "metadata">,
  req?: Request,
) {
  const agent = req?.headers.get("user-agent")
  await tx.auditLog.create({ data: {
    ...entry, ip: req ? resolveClientIp(req) : undefined,
    userAgent: agent ? sanitizeAgentErrorText(agent, 256) : undefined,
  } })
}
