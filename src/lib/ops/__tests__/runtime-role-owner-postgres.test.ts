import { expect, it } from "vitest"
import { verifyDatabaseRole } from "../runtime-role"

it.runIf(process.env.SCHOLAR_TEST_JOB_DB === "1" && process.env.SCHOLAR_TEST_RLS !== "1")(
  "does not mistake the fixture migration owner for a runtime identity", async () => {
    const url = process.env.DATABASE_URL
    if (!url || !["127.0.0.1", "localhost", "[::1]"].includes(new URL(url).hostname)) {
      throw new Error("Disposable loopback database required")
    }
    const { prisma: owner } = await import("../../prisma")
    try {
      await expect(verifyDatabaseRole("web", owner)).rejects.toThrow("UnsafeRuntimeRole")
      await expect(verifyDatabaseRole("worker", owner)).rejects.toThrow("UnsafeRuntimeRole")
    } finally {
      await owner.$disconnect()
    }
  }
)
