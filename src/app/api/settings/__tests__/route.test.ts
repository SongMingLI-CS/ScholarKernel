import { beforeEach, describe, expect, it, vi } from "vitest"

import { GET, PATCH } from "../route"

const { createMany, findUnique, update } = vi.hoisted(() => ({
  createMany: vi.fn(),
  findUnique: vi.fn(),
  update: vi.fn(),
}))

vi.mock("@/lib/auth-user", () => ({
  resolveUserIdFromRequest: vi.fn(async () => "user-test"),
}))

vi.mock("@/lib/crypto-server", () => ({
  encryptForStorage: (plain: string) => `enc:${plain}`,
  decryptFromStorage: (stored: string) => stored.replace(/^enc:/, ""),
}))

vi.mock("@/lib/prisma", () => ({
  prisma: {
    userSetting: {
      createMany,
      findUnique,
      update,
    },
  },
}))

import { resolveUserIdFromRequest } from "@/lib/auth-user"

describe("/api/settings", () => {
  beforeEach(() => {
    vi.resetAllMocks()
    vi.mocked(resolveUserIdFromRequest).mockResolvedValue("user-test")
    createMany.mockResolvedValue({ count: 1 })
    findUnique.mockResolvedValue({
      userId: "user-test",
      theme: "dark",
      runtimeKeys: null,
      updatedAt: new Date("2026-01-01T00:00:00.000Z"),
    })
  })

  it("GET returns 401 when unauthenticated", async () => {
    vi.mocked(resolveUserIdFromRequest).mockResolvedValueOnce(null)
    const res = await GET(new Request("http://localhost/api/settings"))
    expect(res.status).toBe(401)
    expect(createMany).not.toHaveBeenCalled()
  })

  it("GET returns settings payload", async () => {
    const res = await GET(new Request("http://localhost/api/settings"))
    expect(res.status).toBe(200)
    const json = (await res.json()) as { userId: string; theme: string }
    expect(json.userId).toBe("user-test")
    expect(json.theme).toBe("dark")
    expect(createMany).toHaveBeenCalledWith({
      data: [{ userId: "user-test", theme: "dark" }],
      skipDuplicates: true,
    })
    expect(findUnique).toHaveBeenCalledWith({ where: { userId: "user-test" } })
  })

  it("GET preserves existing settings when initialization skips a duplicate", async () => {
    createMany.mockResolvedValueOnce({ count: 0 })
    findUnique.mockResolvedValueOnce({
      userId: "user-test",
      theme: "light",
      runtimeKeys: null,
      updatedAt: new Date("2026-01-02T00:00:00.000Z"),
    })
    const res = await GET(new Request("http://localhost/api/settings"))
    expect(res.status).toBe(200)
    expect(await res.json()).toEqual({
      userId: "user-test", theme: "light", runtimeKeys: null, updatedAt: "2026-01-02T00:00:00.000Z",
    })
  })

  it("GET returns 500 when initialization fails", async () => {
    vi.spyOn(console, "error").mockImplementation(() => {})
    createMany.mockRejectedValueOnce(new Error("database unavailable"))
    const res = await GET(new Request("http://localhost/api/settings"))
    expect(res.status).toBe(500)
    expect(await res.json()).toEqual({ error: "Failed to load settings" })
  })

  it("GET returns 500 when the initialized settings row cannot be found", async () => {
    vi.spyOn(console, "error").mockImplementation(() => {})
    findUnique.mockResolvedValueOnce(null)
    const res = await GET(new Request("http://localhost/api/settings"))
    expect(res.status).toBe(500)
    expect(await res.json()).toEqual({ error: "Failed to load settings" })
  })

  it("PATCH returns 401 without writing settings when unauthenticated", async () => {
    vi.mocked(resolveUserIdFromRequest).mockResolvedValueOnce(null)
    const res = await PATCH(new Request("http://localhost/api/settings", {
      method: "PATCH",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ theme: "light" }),
    }))
    expect(res.status).toBe(401)
    expect(createMany).not.toHaveBeenCalled()
    expect(update).not.toHaveBeenCalled()
  })

  it("PATCH returns 400 on invalid body", async () => {
    const req = new Request("http://localhost/api/settings", {
      method: "PATCH",
      headers: { "Content-Type": "application/json" },
      body: "not-json",
    })
    const res = await PATCH(req)
    expect(res.status).toBe(400)
  })

  it("PATCH updates theme", async () => {
    update.mockResolvedValueOnce({
      userId: "user-test",
      theme: "light",
      runtimeKeys: null,
      updatedAt: new Date("2026-01-02T00:00:00.000Z"),
    })
    const req = new Request("http://localhost/api/settings", {
      method: "PATCH",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ theme: "light" }),
    })
    const res = await PATCH(req)
    expect(res.status).toBe(200)
    const json = (await res.json()) as { theme: string }
    expect(json.theme).toBe("light")
    expect(update).toHaveBeenCalledWith({ where: { userId: "user-test" }, data: { theme: "light" } })
  })

  it("PATCH returns 500 when saving settings fails", async () => {
    vi.spyOn(console, "error").mockImplementation(() => {})
    update.mockRejectedValueOnce(new Error("database unavailable"))
    const res = await PATCH(new Request("http://localhost/api/settings", {
      method: "PATCH",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ theme: "light" }),
    }))
    expect(res.status).toBe(500)
    expect(await res.json()).toEqual({ error: "Failed to update settings" })
  })
})
