import { beforeEach, describe, expect, it, vi } from "vitest"

import { POST } from "../route"

const { runAgentOnServer, createMany, findUnique } = vi.hoisted(() => ({
  runAgentOnServer: vi.fn(),
  createMany: vi.fn(),
  findUnique: vi.fn(),
}))

vi.mock("@/lib/auth-user", () => ({
  resolveUserIdFromRequest: vi.fn(async () => "user-test"),
}))

vi.mock("@/lib/agent-server-run", () => ({
  runAgentOnServer,
}))

vi.mock("@/lib/prisma", () => ({
  prisma: {
    userBilling: {
      createMany,
      findUnique,
    },
  },
}))

import { resolveUserIdFromRequest } from "@/lib/auth-user"

describe("POST /api/agent/run", () => {
  beforeEach(() => {
    vi.resetAllMocks()
    vi.mocked(resolveUserIdFromRequest).mockResolvedValue("user-test")
    createMany.mockResolvedValue({ count: 1 })
    findUnique.mockResolvedValue({
      userId: "user-test", tokenUsed: 0, tokenQuota: 500_000, totalSpent: 0,
      updatedAt: new Date("2026-01-01T00:00:00.000Z"),
    })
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
    expect(createMany).not.toHaveBeenCalled()
    expect(runAgentOnServer).not.toHaveBeenCalled()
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
    expect(createMany).not.toHaveBeenCalled()
    expect(runAgentOnServer).not.toHaveBeenCalled()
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
    expect(createMany).toHaveBeenCalledWith({
      data: [{ userId: "user-test", tokenQuota: 500_000, tokenUsed: 0, totalSpent: 0 }],
      skipDuplicates: true,
    })
    expect(findUnique).toHaveBeenCalledWith({ where: { userId: "user-test" } })
    expect(runAgentOnServer).toHaveBeenCalledWith(expect.objectContaining({ userId: "user-test", userInput: "explain attention" }))
  })

  it.each([500_000, 500_001])("returns 402 without running the agent when usage is %i", async (tokenUsed) => {
    createMany.mockResolvedValueOnce({ count: 0 })
    findUnique.mockResolvedValueOnce({
      userId: "user-test", tokenUsed, tokenQuota: 500_000, totalSpent: 1,
      updatedAt: new Date("2026-01-01T00:00:00.000Z"),
    })
    const res = await POST(new Request("http://localhost/api/agent/run", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ userInput: "hi", provider: { providerId: "ollama", model: "m" } }),
    }))
    expect(res.status).toBe(402)
    expect(await res.json()).toMatchObject({ error: "Quota Exceeded", code: 402 })
    expect(runAgentOnServer).not.toHaveBeenCalled()
  })

  it("runs the agent when one token remains", async () => {
    createMany.mockResolvedValueOnce({ count: 0 })
    findUnique.mockResolvedValueOnce({
      userId: "user-test", tokenUsed: 499_999, tokenQuota: 500_000, totalSpent: 1,
      updatedAt: new Date("2026-01-01T00:00:00.000Z"),
    })
    runAgentOnServer.mockResolvedValueOnce({ final: "last token", nodes: [], sources: [] })
    const res = await POST(new Request("http://localhost/api/agent/run", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ userInput: "hi", provider: { providerId: "ollama", model: "m" } }),
    }))
    expect(res.status).toBe(200)
    expect(await res.json()).toMatchObject({ final: "last token" })
  })
})
