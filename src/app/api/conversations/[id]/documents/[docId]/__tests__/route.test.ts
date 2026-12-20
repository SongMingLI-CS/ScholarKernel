import { beforeEach, describe, expect, it, vi } from "vitest"

import { GET, PATCH } from "../route"

const { findFirst, update, compareRevision, appendRevision } = vi.hoisted(() => ({
  compareRevision: vi.fn(async () => [{ version: 2, content: "A", revisionVersion: null as number | null,
    revisionContent: null as string | null, snapshotVersion: null as number | null }]),
  appendRevision: vi.fn(),
  findFirst: vi.fn(),
  update: vi.fn(),
}))

vi.mock("@/lib/auth-user", () => ({
  resolveUserIdFromRequest: vi.fn(async () => "user-test"),
  conversationOwnerWhere: (userId: string) => ({ userId }),
}))

vi.mock("@/lib/prisma", () => ({
  prisma: {
    $queryRaw: vi.fn(async (sql: TemplateStringsArray) => {
      const statement = sql.join("?")
      if (statement.includes("set_config(") || statement.includes("FOR UPDATE")) return []
      if (statement.includes("LEFT JOIN LATERAL")) return compareRevision()
      throw new Error("Unexpected query")
    }),
    $transaction<T>(run: (tx: unknown) => Promise<T>) { return run(this) },
    conversation: { findFirst },
    document: { findFirst, update },
    documentRevision: { create: appendRevision },
  },
}))

import { resolveUserIdFromRequest } from "@/lib/auth-user"

const ctx = { params: Promise.resolve({ id: "conv-1", docId: "doc-1" }) }

describe("PATCH /api/conversations/[id]/documents/[docId]", () => {
  beforeEach(() => {
    vi.clearAllMocks()
    findFirst.mockReset()
    update.mockReset()
    vi.mocked(resolveUserIdFromRequest).mockResolvedValue("user-test")
  })

  it("returns 400 for empty patch body", async () => {
    findFirst.mockResolvedValueOnce({ id: "conv-1" })
    const req = new Request("http://localhost/api/conversations/conv-1/documents/doc-1", {
      method: "PATCH",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({}),
    })
    const res = await PATCH(req, ctx)
    expect(res.status).toBe(400)
  })

  it("returns 404 when document missing", async () => {
    findFirst
      .mockResolvedValueOnce({ id: "conv-1" })
      .mockResolvedValueOnce(null)
    const req = new Request("http://localhost/api/conversations/conv-1/documents/doc-1", {
      method: "PATCH",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ content: "updated", baseVersion: 2 }),
    })
    const res = await PATCH(req, ctx)
    expect(res.status).toBe(404)
  })

  it("updates document content and bumps version", async () => {
    findFirst
      .mockResolvedValueOnce({ id: "conv-1" })
      .mockResolvedValueOnce({ id: "doc-1", conversationId: "conv-1", version: 2, title: "综述", content: "A" })
    update.mockResolvedValueOnce({
      id: "doc-1",
      conversationId: "conv-1",
      title: "综述",
      content: "updated",
      version: 3,
      createdAt: new Date("2026-01-01"),
      updatedAt: new Date("2026-01-02"),
    })
    const req = new Request("http://localhost/api/conversations/conv-1/documents/doc-1", {
      method: "PATCH",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ content: "updated", baseVersion: 2 }),
    })
    const res = await PATCH(req, ctx)
    expect(res.status).toBe(200)
    const body = (await res.json()) as { content: string; version: number }
    expect(body.content).toBe("updated")
    expect(body.version).toBe(3)
    expect(update).toHaveBeenCalledWith(
      expect.objectContaining({
        data: expect.objectContaining({ content: "updated", version: 3 }),
      })
    )
  })
})

it.each([[undefined, 428], [1, 409], [2, 200]])("validates base version %s, including no-op patches", async (baseVersion, status) => {
  findFirst.mockResolvedValueOnce({ id: "conv-1" }).mockResolvedValueOnce({ id: "doc-1", version: 2, title: "A", content: "A" })
  update.mockClear()
  const res = await PATCH(new Request("http://localhost/", { method: "PATCH", body: JSON.stringify({ content: "A", baseVersion }) }), ctx)
  expect(res.status).toBe(status)
  expect(res.headers.get("Cache-Control")).toContain("no-store")
  expect(update).not.toHaveBeenCalled()
})

it("reads by conversation and document together", async () => {
  findFirst.mockResolvedValueOnce({ id: "conv-1" }).mockResolvedValueOnce({ id: "doc-1", version: 2 })
  expect((await GET(new Request("http://localhost/"), ctx)).status).toBe(200)
  expect(findFirst).toHaveBeenLastCalledWith(expect.objectContaining({ where: { id: "doc-1", conversationId: "conv-1" } }))
})

it.each([
  [1, "A", null, "REVISION_REVIEW_REQUIRED"],
  [2, "different", null, "REVISION_REVIEW_REQUIRED"],
  [2, "A", 1, "REVISION_REVIEW_REQUIRED"],
  [2, "A", 2, "COLLAB_REQUIRED"],
] as const)("rejects unconfirmed or collaborative tips (%s, %s, %s)", async (revisionVersion, revisionContent, snapshotVersion, code) => {
  findFirst.mockResolvedValueOnce({ id: "conv-1" }).mockResolvedValueOnce({ id: "doc-1", version: 2, content: "A", title: "A" })
  compareRevision.mockResolvedValueOnce([{ version: 2, content: "A", revisionVersion, revisionContent, snapshotVersion }])
  const response = await PATCH(new Request("http://localhost/", {
    method: "PATCH", body: JSON.stringify({ baseVersion: 2, content: "B" }),
  }), ctx)
  expect(response.status).toBe(409)
  expect(await response.json()).toEqual({ code, error: code, version: 2 })
  expect(response.headers.get("Cache-Control")).toContain("no-store")
  expect(update).not.toHaveBeenCalled()
  expect(appendRevision).not.toHaveBeenCalled()
})

it("continues a plain revision only after an authorized edit", async () => {
  const original = { id: "doc-1", conversationId: "conv-1", version: 2, content: "A", title: "稿" }
  findFirst.mockResolvedValueOnce({ id: "conv-1" }).mockResolvedValueOnce(original)
  compareRevision.mockResolvedValueOnce([{ version: 2, content: "A", revisionVersion: 2, revisionContent: "A", snapshotVersion: null }])
  update.mockResolvedValueOnce({ ...original, version: 3, content: "B" })
  const response = await PATCH(new Request("http://localhost/", {
    method: "PATCH", body: JSON.stringify({ baseVersion: 2, content: "B" }),
  }), ctx)
  expect(response.status).toBe(200)
  expect(appendRevision).toHaveBeenCalledExactlyOnceWith({
    data: { documentId: "doc-1", actorId: "user-test", version: 3, content: "B" },
  })
})
