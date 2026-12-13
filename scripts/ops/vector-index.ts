import "dotenv/config"
import { readdirSync, readFileSync } from "node:fs"
import { explicitlyDropsVectorIndex, requireVectorIndex } from "../../src/lib/ops/vector"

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
    await requireVectorIndex(prisma)
    console.info("Vector index ready: DocumentChunk.embedding / hnsw / vector_cosine_ops")
  } finally { await closePrisma() }
}

main().catch(() => {
  console.error("Vector index check failed. Inspect the migration database and DocumentChunk_embedding_idx before startup.")
  process.exitCode = 1
})
