import { expect, it } from "vitest"
import { PrismaPg } from "@prisma/adapter-pg"
import { PrismaClient } from "../../../../generated/prisma/client"
import { verifyDatabaseRole } from "../runtime-role"

function database(url?: string) {
  if (!url || !["127.0.0.1", "localhost", "[::1]"].includes(new URL(url).hostname)) {
    throw new Error("Disposable loopback database required")
  }
  return new PrismaClient({ adapter: new PrismaPg({ connectionString: url, max: 1 }) })
}

it.runIf(process.env.SCHOLAR_TEST_RLS === "1")("checks actual restricted roles and rejects reused logins in both directions", async () => {
  const web = database(process.env.DATABASE_URL)
  const worker = database(process.env.WORKER_DATABASE_URL)
  try {
    await verifyDatabaseRole("web", web)
    await verifyDatabaseRole("worker", worker)
    await expect(verifyDatabaseRole("worker", web)).rejects.toThrow("UnsafeRuntimeRole")
    await expect(verifyDatabaseRole("web", worker)).rejects.toThrow("UnsafeRuntimeRole")
    await worker.$queryRaw`SELECT id FROM sk_agent_queue WHERE status = 'pending' LIMIT 1`
    await worker.$queryRaw`SELECT id FROM sk_document_queue LIMIT 1`
  } finally {
    await Promise.all([web.$disconnect(), worker.$disconnect()])
  }
})

it.runIf(process.env.SCHOLAR_TEST_JOB_DB === "1" && process.env.SCHOLAR_TEST_RLS !== "1")(
  "does not mistake the fixture migration owner for a runtime identity", async () => {
    const owner = database(process.env.DATABASE_URL)
    try {
      await expect(verifyDatabaseRole("web", owner)).rejects.toThrow("UnsafeRuntimeRole")
      await expect(verifyDatabaseRole("worker", owner)).rejects.toThrow("UnsafeRuntimeRole")
    } finally {
      await owner.$disconnect()
    }
  }
)
