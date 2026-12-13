import type { Prisma } from "../../../generated/prisma/client"
import type { RerankGatewayResult } from "@/lib/document/rerank-gateway"

export type ProjectReranker = RerankGatewayResult["rerankProvider"]

/** Public literature credentials alone never opt private project text into a remote reranker. */
export function configuredProjectReranker(): ProjectReranker {
  const value = process.env.PROJECT_RERANK_PROVIDER?.trim()
  return value === "cohere" || value === "bge-http" ? value : "lexical"
}

/**
 * The current org allow-list only names LLMs. A restricted list cannot
 * authorize unrelated parser, enrichment, embedding or reranking providers.
 * Call inside the existing tenant transaction; never take policy from a client.
 */
export async function projectProvidersAllowed(tx: Prisma.TransactionClient, organizationId: string) {
  const org = await tx.organization.findUnique({
    where: { id: organizationId }, select: { allowedProviders: true },
  })
  return org?.allowedProviders.length === 0
}
