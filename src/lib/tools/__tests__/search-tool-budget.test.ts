import { afterEach, describe, expect, it, vi } from "vitest"
import { createAcademicSearchTool } from "@/lib/tools/search-tool"

describe("local-only academic search", () => {
  afterEach(() => vi.restoreAllMocks())

  it("uses indexed local evidence and never calls configured external search providers", async () => {
    const fetchSpy = vi.spyOn(globalThis, "fetch").mockRejectedValue(new Error("Network call forbidden in test"))
    const tool = createAcademicSearchTool({
      localOnly: true,
      tavilyApiKey: "test-tavily-key",
      serperApiKey: "test-serper-key",
      retrieveLocalEvidence: async () => [{ source_id: "", title: "Local paper", url: "scholarkernel://documents/d/chunks/c", snippet: "Indexed evidence", sourceKind: "local_document", documentId: "d", chunkId: "c", pageNumber: null }],
    })
    const result = await tool.execute!({ search_query: "retrieval evaluation", academicOnly: true, maxResults: 5, rerankTopK: 5 }, {} as never)
    expect(result).toMatchObject({ provider: "local", status: "ok", total: 1, results: [{ title: "Local paper", pageNumber: null }] })
    expect(fetchSpy).not.toHaveBeenCalled()
  })

  it("keeps unknown local pages null and reports an empty local index without network fallback", async () => {
    const fetchSpy = vi.spyOn(globalThis, "fetch").mockRejectedValue(new Error("Network call forbidden in test"))
    const tool = createAcademicSearchTool({ localOnly: true, retrieveLocalEvidence: async () => [] })
    const result = await tool.execute!({ search_query: "missing evidence", academicOnly: true, maxResults: 5, rerankTopK: 5 }, {} as never)
    expect(result).toMatchObject({ provider: "local", status: "empty", total: 0 })
    expect(fetchSpy).not.toHaveBeenCalled()
  })
})
