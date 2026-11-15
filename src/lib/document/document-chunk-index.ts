import { createHash } from "node:crypto"

import type { Prisma } from "../../../generated/prisma/client"
import { parseAcademicChunks, semanticChunkAcademicText, type AcademicChunk } from "@/lib/document/academic-semantic-chunker"
import { configuredLocalEmbeddingProvider } from "@/lib/document/embedding-gateway"

export const ACADEMIC_CHUNK_PARSER_VERSION = "academic-semantic-v3"

function sha256(value: string): string {
  return createHash("sha256").update(value, "utf8").digest("hex")
}

export function buildDocumentChunkRows(documentId: string, content: string, providedChunks?: unknown) {
  let chunks: AcademicChunk[] = []
  if (providedChunks !== undefined) {
    try {
      chunks = parseAcademicChunks(providedChunks)
    } catch {
      chunks = []
    }
  }
  if (!chunks.length && content.trim()) chunks = semanticChunkAcademicText({ text: content })

  return chunks.map((chunk, chunkIndex) => {
    const text = chunk.text.trim()
    return {
      id: sha256(`${documentId}\0${chunkIndex}\0${text}`),
      documentId,
      chunkIndex,
      section: chunk.metadata.section,
      pageNumber: chunk.metadata.page ?? null,
      content: text,
      contentHash: sha256(text),
      parserVersion: ACADEMIC_CHUNK_PARSER_VERSION,
    }
  }).filter((chunk) => chunk.content.length > 0)
}

export async function replaceDocumentChunkIndex(
  tx: Prisma.TransactionClient,
  documentId: string,
  content: string,
  providedChunks?: unknown
) {
  const rows = buildDocumentChunkRows(documentId, content, providedChunks)
  const ids = rows.map((row) => row.id)
  await tx.documentChunk.deleteMany({ where: { documentId, ...(ids.length ? { id: { notIn: ids } } : {}) } })
  if (rows.length) await tx.documentChunk.createMany({ data: rows, skipDuplicates: true })
  return rows
}

export async function indexDocumentChunkEmbeddings(documentId: string, chunkIds: string[]) {
  const provider = configuredLocalEmbeddingProvider()
  if (!provider || !chunkIds.length) return { status: "disabled" as const }
  const { prisma } = await import("@/lib/prisma")
  const chunks = await prisma.documentChunk.findMany({
    where: { documentId, id: { in: chunkIds } },
    orderBy: { chunkIndex: "asc" },
    select: { id: true, content: true, embedding: true, embeddingModel: true, embeddingRevision: true },
  })
  const missing = chunks.filter((chunk) =>
    !chunk.embedding || chunk.embeddingModel !== provider.model || chunk.embeddingRevision !== provider.revision
  )
  if (!missing.length) return { status: "indexed" as const, count: chunks.length, model: provider.model, revision: provider.revision }

  const output = await provider.embedBatch(missing.map((chunk) => chunk.content), "passage")
  await prisma.$transaction(async (tx) => {
    for (let index = 0; index < missing.length; index += 1) {
      const chunk = missing[index]!
      await tx.documentChunk.updateMany({
        where: { id: chunk.id, documentId },
        data: {
          embedding: JSON.parse(JSON.stringify(output.vectors[index]!)) as Prisma.InputJsonValue,
          embeddingModel: output.model,
          embeddingRevision: output.revision,
        },
      })
    }
  })
  return { status: "indexed" as const, count: missing.length, model: output.model, revision: output.revision }
}
