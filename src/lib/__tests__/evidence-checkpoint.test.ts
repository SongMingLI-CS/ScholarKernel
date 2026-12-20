import { beforeEach, expect, it, vi } from "vitest"
import { prepareProjectEvidence } from "../retrieval/evidence-checkpoint"
import { mergeResearchEvidence, sourceDigest } from "../retrieval/research-map"
import type { WorkflowCheckpoint } from "../agent/job-step-checkpoint"
import type { LibraryHit } from "../retrieval/hybrid-search"
import type { AcademicSearchResponse } from "../tools/search-tool"

const { search, project, chunks, authorize } = vi.hoisted(() => ({
  search: vi.fn(), project: vi.fn(), chunks: vi.fn(), authorize: vi.fn(),
}))
vi.mock("../retrieval/hybrid-search", () => ({ hybridSearch: search }))
vi.mock("../auth/rbac", () => ({ withOrganization: authorize }))

const hits: LibraryHit[] = ["a", "b"].map((id, index) => ({
  source_id: String(index + 1), documentId: id, chunkId: "c" + id,
  embeddingVersion: "v1", url: "/api/documents/" + id + "/preview?chunkId=c" + id,
  title: "Version " + id, snippet: "Synthetic content " + id, sectionTitle: null,
  bbox: null, page: 3, pageBasis: "pdf",
}))
const rows = hits.map(h => ({
  id: h.chunkId, documentId: h.documentId, text: h.snippet, sectionTitle: null,
  page: h.page, pageBasis: h.pageBasis, bbox: null,
  document: { title: h.title, doi: null, arxivId: null, embeddingVersion: h.embeddingVersion },
})).reverse()
const completed = new Map<string, unknown>()
const save = vi.fn<WorkflowCheckpoint["save"]>(async step => {
  if (step.status === "done") completed.set(step.stepKey, step.output)
})
const input = { projectId: "project", userId: "user", query: "method", limit: 8, checkpoint: { completed, save } }
beforeEach(() => {
  vi.clearAllMocks()
  completed.clear()
  search.mockResolvedValue(hits)
  project.mockResolvedValue({ id: "project" })
  chunks.mockResolvedValue(rows)
  authorize.mockImplementation((_actor, _org, _permission, fn) =>
    fn({ project: { findFirst: project }, documentChunk: { findMany: chunks } }))
})

it("commits the ordered IDs before reuse, ignores reranking and rechecks permissions", async () => {
  const first = await prepareProjectEvidence(input)
  expect(first).toEqual(hits)
  expect(save.mock.calls.map(([s]) => s.status)).toEqual(["running", "done"])
  const persisted = completed.get("project_evidence:v1")
  expect(JSON.stringify(persisted)).not.toContain("Synthetic content")
  search.mockResolvedValue([...hits].reverse())
  expect(await prepareProjectEvidence(input)).toEqual(hits)
  expect(search).toHaveBeenCalledTimes(1)
  expect(chunks.mock.calls[0][0].where.document).toMatchObject({
    userId: "user", projectId: "project", organizationId: "user", status: "ready",
  })
  project.mockResolvedValue(null)
  await expect(prepareProjectEvidence(input)).rejects.toThrow("EvidenceChanged")
})

it("keeps a successful miss empty even after ingest and stops on a failed lookup or save", async () => {
  search.mockResolvedValueOnce([])
  expect(await prepareProjectEvidence(input)).toEqual([])
  expect(await prepareProjectEvidence(input)).toEqual([])
  completed.clear()
  search.mockRejectedValueOnce(new Error("db"))
  await expect(prepareProjectEvidence(input)).rejects.toThrow("db")
  expect(completed.size).toBe(0)
  save.mockRejectedValueOnce(new Error("lost lease"))
  await expect(prepareProjectEvidence(input)).rejects.toThrow("lost lease")
  expect(search).toHaveBeenCalledTimes(2)
})

it("refuses missing, reindexed, edited or unversioned dependencies", async () => {
  await prepareProjectEvidence(input)
  for (const changed of [rows.slice(1), [{ ...rows[0], text: "edited" }, rows[1]],
    [{ ...rows[0], document: { ...rows[0].document, embeddingVersion: "v2" } }, rows[1]]]) {
    chunks.mockResolvedValueOnce(changed)
    await expect(prepareProjectEvidence(input)).rejects.toThrow("EvidenceChanged")
  }
  completed.clear()
  completed.set("reasoning:written", { ok: true })
  await expect(prepareProjectEvidence(input)).rejects.toThrow("EvidenceChanged")
  expect(search).toHaveBeenCalledTimes(1)
})

it("only freezes passages fitting the context, including the token limit", async () => {
  const many = Array.from({ length: 10 }, (_, n) => ({
    ...hits[0], chunkId: "c" + n, documentId: String(n), source_id: String(n + 1), snippet: "测".repeat(600),
  }))
  search.mockResolvedValue(many)
  const retained = await prepareProjectEvidence(input)
  expect(retained).toEqual(many.slice(0, 5))
  expect(completed.get("project_evidence:v1")).toMatchObject({ ordered: retained.map(h => ({ chunkId: h.chunkId })) })
})

it("renumbers research to match the merged bibliography and detects a change to an earlier source", async () => {
  const response: AcademicSearchResponse = { provider: "scholarly", query: "method", academicOnly: true, total: 3, status: "ok",
    results: [{ ...hits[0], source_id: "1", url: "https://example.org/new" }, hits[0], hits[1]] }
  const combined = mergeResearchEvidence(hits, response)
  expect(combined.sources.map(h => h.source_id)).toEqual(["1", "2", "3"])
  expect(combined.response.results.map(h => h.source_id)).toEqual(["3", "1", "2"])
  expect(await sourceDigest(combined.sources)).not.toBe(await sourceDigest([...combined.sources].reverse()))
})
