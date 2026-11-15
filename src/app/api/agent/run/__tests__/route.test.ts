import { beforeEach, describe, expect, it, vi } from "vitest"

import { POST } from "../route"

const { runAgentOnServer, findOwnedConversation } = vi.hoisted(() => ({
  runAgentOnServer: vi.fn(),
  findOwnedConversation: vi.fn(),
}))

vi.mock("@/lib/auth-user", () => ({
  resolveUserIdFromRequest: vi.fn(async () => "user-test"),
}))

vi.mock("@/lib/agent-server-run", () => ({
  runAgentOnServer,
}))
vi.mock("@/lib/conversation-access", () => ({ findOwnedConversation }))

vi.mock("@/lib/prisma", () => ({
  prisma: {
    userBilling: {
      upsert: vi.fn(async ({ where, create }: { where: { userId: string }; create: { userId: string; tokenQuota: number } }) => ({
        userId: where.userId,
        tokenUsed: 0,
        tokenQuota: create.tokenQuota,
        totalSpent: 0,
        updatedAt: new Date(),
      })),
    },
  },
}))

import { resolveUserIdFromRequest } from "@/lib/auth-user"

describe("POST /api/agent/run", () => {
  beforeEach(() => {
    vi.clearAllMocks()
    vi.mocked(resolveUserIdFromRequest).mockResolvedValue("user-test")
    findOwnedConversation.mockResolvedValue({ id: "conv-test" })
  })

  it("returns 401 when unauthenticated", async () => {
    vi.mocked(resolveUserIdFromRequest).mockResolvedValueOnce(null)
    const res = await POST(
      new Request("http://localhost/api/agent/run", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ userInput: "hi", provider: { providerId: "ollama", model: "m" } }),
      })
    )
    expect(res.status).toBe(401)
  })

  it("returns 400 for invalid body", async () => {
    const res = await POST(
      new Request("http://localhost/api/agent/run", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ userInput: "" }),
      })
    )
    expect(res.status).toBe(400)
  })

  it("returns agent result on success", async () => {
    runAgentOnServer.mockResolvedValueOnce({ final: "done", nodes: [], sources: [] })
    const res = await POST(
      new Request("http://localhost/api/agent/run", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({
          userInput: "explain attention",
          provider: { providerId: "ollama", model: "llama3.1", baseUrl: "http://localhost:11434" },
        }),
      })
    )
    expect(res.status).toBe(200)
    const json = (await res.json()) as { final: string }
    expect(json.final).toBe("done")
  })

  it("rejects an unowned conversation before running the agent", async () => {
    findOwnedConversation.mockResolvedValueOnce(null)
    const response = await POST(new Request("http://localhost/api/agent/run", {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({
        userInput: "search my paper",
        provider: { providerId: "ollama", model: "llama3.1" },
        conversationId: "conv-other-user",
      }),
    }))

    expect(response.status).toBe(404)
    expect(runAgentOnServer).not.toHaveBeenCalled()
  })

  it("passes an owned conversation into Agent execution", async () => {
    runAgentOnServer.mockResolvedValueOnce({ final: "done", nodes: [], sources: [] })
    const response = await POST(new Request("http://localhost/api/agent/run", {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({
        userInput: "search the current paper",
        provider: { providerId: "ollama", model: "llama3.1" },
        conversationId: "conv-test",
      }),
    }))

    expect(response.status).toBe(200)
    expect(runAgentOnServer).toHaveBeenCalledWith(expect.objectContaining({ conversationId: "conv-test" }))
  })
})
