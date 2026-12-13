import type { PrismaClient } from "../../../generated/prisma/client"

// A guard for conventional generated migration statements, not a general SQL parser.
// The live catalog check after deploy also catches renamed, partial or invalid indexes.
export function explicitlyDropsVectorIndex(sql: string) {
  return /\bDROP\s+INDEX\b[^;]*\bDocumentChunk_embedding_idx\b/i.test(sql.replace(/--[^\n]*|\/\*[\s\S]*?\*\//g, " "))
}

export async function requireVectorIndex(db: Pick<PrismaClient, "$queryRaw">) {
  const [result] = await db.$queryRaw<{ valid: boolean }[]>`
    SELECT EXISTS (
      SELECT 1 FROM pg_catalog.pg_index i
      JOIN pg_catalog.pg_class idx ON idx.oid = i.indexrelid
      JOIN pg_catalog.pg_am am ON am.oid = idx.relam
      JOIN pg_catalog.pg_opclass op ON op.oid = i.indclass[0]
      JOIN pg_catalog.pg_attribute col ON col.attrelid = i.indrelid AND col.attnum = i.indkey[0]
      WHERE i.indrelid = to_regclass('"DocumentChunk"')
        AND idx.relname = 'DocumentChunk_embedding_idx'
        AND am.amname = 'hnsw' AND op.opcname = 'vector_cosine_ops'
        AND col.attname = 'embedding' AND i.indnkeyatts = 1
        AND i.indisvalid AND i.indisready AND i.indpred IS NULL
    ) AS valid`
  if (!result?.valid) throw new Error()
}
