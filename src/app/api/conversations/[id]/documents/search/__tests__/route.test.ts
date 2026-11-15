import { beforeEach, describe, expect, it, vi } from "vitest"

const search = vi.hoisted(() => vi.fn())
vi.mock("@/lib/auth-user", () => ({ resolveUserIdFromRequest: vi.fn(async () => "user-a") }))
vi.mock("@/lib/document/search-conversation-chunks", () => ({ searchConversationDocumentChunks: search }))

import { POST } from "../route"
import { resolveUserIdFromRequest } from "@/lib/auth-user"

const ctx = { params: Promise.resolve({ id: "conv-a" }) }

function request(body: unknown) {
  return new Request("http://localhost/api/conversations/conv-a/documents/search", {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify(body),
  })
}

describe("POST conversation local document search", () => {
  beforeEach(() => {
    vi.clearAllMocks()
    vi.mocked(resolveUserIdFromRequest).mockResolvedValue("user-a")
  })

  it("requires authentication and bounds query size and result count", async () => {
    vi.mocked(resolveUserIdFromRequest).mockResolvedValueOnce(null)
    expect((await POST(request({ query: "attention" }), ctx)).status).toBe(401)
    expect((await POST(request({ query: " " }), ctx)).status).toBe(400)
    expect((await POST(request({ query: "attention", topK: 21 }), ctx)).status).toBe(400)
    expect(search).not.toHaveBeenCalled()
  })

  it("forwards only the authenticated user and route conversation to retrieval", async () => {
    search.mockResolvedValueOnce({ hits: [], retrievers: { bm25: true, dense: false, rrf: false, reranker: null }, scannedChunks: 1 })
    const response = await POST(request({ query: "attention mechanism", topK: 4 }), ctx)

    expect(response.status).toBe(200)
    expect(search).toHaveBeenCalledWith("user-a", "conv-a", "attention mechanism", 4)
  })
})
