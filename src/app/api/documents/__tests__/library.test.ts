import { expect, it, vi } from "vitest"
import { POST as upload } from "../upload-url/route"
import { POST as ingest } from "../ingest/route"
import { GET as preview } from "../[id]/preview/route"
import { POST as search } from "../search/route"
import { GET as list, POST as create } from "../projects/route"

const session = vi.hoisted(() => vi.fn<() => Promise<string | null>>())
vi.mock("@/lib/auth-user", () => ({ resolveUserIdFromRequest: session }))
vi.mock("@/lib/prisma", () => ({ prisma: {} }))
vi.mock("@/lib/rate-limit", () => ({ enforceRateLimit: async () => null }))

it.each([upload, ingest, preview, search, list, create])("rejects unauthenticated library requests before reading any input (%#)", async route => {
  session.mockResolvedValue(null)
  const request = new Request("https://scholar.test/api/documents", { method: "POST", body: "{}" })
  expect((await route(request, { params: Promise.resolve({ id: "test" }) })).status).toBe(401)
  expect(request.bodyUsed).toBe(false)
})

it("rejects excessive or mismatched uploads before generating signed URLs", async () => {
  session.mockResolvedValue("owner")
  for (const size of [0, -1, 50 * 1024 * 1024 + 1]) {
    const req = new Request("https://app.test/upload-url", { method: "POST", body: JSON.stringify({
      filename: "research.pdf", mimeType: "application/pdf", size, projectId: "id",
    }) })
    expect((await upload(req)).status).toBe(400)
  }
})
