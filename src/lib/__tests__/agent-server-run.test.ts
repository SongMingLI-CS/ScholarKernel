import { beforeEach, describe, expect, it, vi } from "vitest"

const state = vi.hoisted(() => ({ executorDeps: null as Record<string, unknown> | null, search: vi.fn() }))

vi.mock("@/lib/agent-executor", () => ({
  AgentExecutor: class {
    constructor(deps: Record<string, unknown>) {
      state.executorDeps = deps
    }
    async run() {
      return { final: "done", nodes: [], sources: [] }
    }
  },
}))
vi.mock("@/lib/document/search-conversation-chunks", () => ({
  searchConversationDocumentChunks: state.search,
}))
vi.mock("@/lib/prisma", () => ({ prisma: {} }))

import { runAgentOnServer } from "@/lib/agent-server-run"

describe("runAgentOnServer conversation retrieval injection", () => {
  beforeEach(() => {
    vi.clearAllMocks()
    state.executorDeps = null
    state.search.mockResolvedValue({ hits: [{ source_id: "1", title: "Paper", url: "scholarkernel://documents/doc/chunks/chunk" }] })
  })

  it("injects a user and conversation scoped retrieval callback", async () => {
    await runAgentOnServer({
      userId: "user-a",
      conversationId: "conv-a",
      userInput: "Search this paper",
      activeProvider: { providerId: "ollama", model: "test" },
    })

    const retrieve = state.executorDeps?.retrieveLocalEvidence as (query: string) => Promise<unknown>
    expect(retrieve).toBeTypeOf("function")
    await expect(retrieve("attention mechanism")).resolves.toEqual([
      { source_id: "1", title: "Paper", url: "scholarkernel://documents/doc/chunks/chunk" },
    ])
    expect(state.search).toHaveBeenCalledWith("user-a", "conv-a", "attention mechanism")
  })

  it("does not configure local-document retrieval without a conversation", async () => {
    await runAgentOnServer({ userId: "user-a", userInput: "hello", activeProvider: { providerId: "ollama", model: "test" } })
    expect(state.executorDeps?.retrieveLocalEvidence).toBeUndefined()
    expect(state.search).not.toHaveBeenCalled()
  })
})
