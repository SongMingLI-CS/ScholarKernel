import "dotenv/config"
import { readdirSync, readFileSync } from "node:fs"
import { explicitlyDropsVectorIndex } from "../../src/lib/ops/vector"

async function main() {
  if (process.argv.includes("--check-sql")) {
    for (const dir of readdirSync("prisma/migrations", { withFileTypes: true })) {
      if (!dir.isDirectory()) continue
      const file = "prisma/migrations/" + dir.name + "/migration.sql"
      if (explicitlyDropsVectorIndex(readFileSync(file, "utf8"))) {
        console.error("Review generated migration before deploying: " + file)
        process.exitCode = 1
      }
    }
    return
  }
  const url = process.env.MIGRATION_DATABASE_URL || process.env.DIRECT_URL || process.env.DATABASE_URL
  if (!url) throw new Error()
  process.env.DATABASE_URL = url
  const { prisma, closePrisma } = await import("../../src/lib/prisma")
  try {
    const [result] = await prisma.$queryRaw<{ valid: boolean }[]>`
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
    console.info("Vector index ready: DocumentChunk.embedding / hnsw / vector_cosine_ops")
  } finally { await closePrisma() }
}

main().catch(() => {
  console.error("Vector index check failed. Inspect the migration database and DocumentChunk_embedding_idx before startup.")
  process.exitCode = 1
})
