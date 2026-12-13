import { readdirSync, readFileSync } from "node:fs"
import { expect, it } from "vitest"
import { explicitlyDropsVectorIndex } from "../vector"

it("rejects Prisma-generated drops even when schema-qualified or multiline", () => {
  expect(explicitlyDropsVectorIndex('DROP INDEX "DocumentChunk_embedding_idx";')).toBe(true)
  expect(explicitlyDropsVectorIndex('DROP INDEX CONCURRENTLY IF EXISTS\n "public"."DocumentChunk_embedding_idx" CASCADE;')).toBe(true)
  expect(explicitlyDropsVectorIndex('DROP INDEX "something_else";')).toBe(false)
})

it("preserves the manually managed HNSW index in committed migrations", () => {
  const migrations = readdirSync("prisma/migrations", { withFileTypes: true }).filter(item => item.isDirectory())
  for (const item of migrations) {
    const sql = readFileSync("prisma/migrations/" + item.name + "/migration.sql", "utf8")
    expect(explicitlyDropsVectorIndex(sql), item.name).toBe(false)
  }
})
