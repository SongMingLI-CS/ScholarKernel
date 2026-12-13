import type { Document } from "@hocuspocus/server"
import { afterEach, describe, expect, it, vi } from "vitest"
import { RoomAuthorization, type Member } from "@/collaboration/authorization"

function room(...ids: string[]) {
  const connections = ids.map(userId => ({ context: { userId }, close: vi.fn() }))
  const document = { getConnections: () => connections, isDestroyed: false } as unknown as Document
  return { document, connections }
}

const allowed = (userId: string): Member => ({ userId, version: 1 })
afterEach(() => vi.useRealTimers())

describe("room ACL batches", () => {
  it("checks 128 concurrent frames for all recipients in one query, without positive caching", async () => {
    const actors = Array.from({ length: 20 }, (_, i) => "user-" + i)
    const { document, connections } = room(...actors, actors[0])
    const lookup = vi.fn(async (users: string[]) => users.map(allowed))
    const gate = new RoomAuthorization(document, lookup)
    const frames = await Promise.all(Array.from({ length: 128 }, () => gate.check("message")))
    expect(lookup).toHaveBeenCalledTimes(1)
    expect(lookup).toHaveBeenCalledWith(actors)
    expect(frames.every(result => result.allowed.size === 20)).toBe(true)
    lookup.mockResolvedValueOnce(actors.slice(1).map(allowed))
    const next = await gate.check("message")
    expect(next.allowed.has(actors[0])).toBe(false)
    expect(lookup).toHaveBeenCalledTimes(2)
    expect(connections[0].close).toHaveBeenCalledWith({ code: 4403, reason: "Forbidden" })
    expect(connections[20].close).toHaveBeenCalled()
  })

  it("does not admit a later frame against an earlier in-flight statement", async () => {
    const { document } = room("owner", "editor")
    let resolve!: (users: Member[]) => void
    const held = new Promise<Member[]>(done => { resolve = done })
    const lookup = vi.fn(async () => [allowed("owner")]).mockReturnValueOnce(held)
    const gate = new RoomAuthorization(document, lookup)
    const earlier = gate.check("message")
    await vi.waitFor(() => expect(lookup).toHaveBeenCalledTimes(1))
    const later = gate.check("message")
    resolve([allowed("owner"), allowed("editor")])
    expect((await earlier).allowed.has("editor")).toBe(true)
    expect((await later).allowed.has("editor")).toBe(false)
    expect(lookup).toHaveBeenCalledTimes(2)
  })

  it.each(["hint", "join"])("drops a stale result on a %s during the query", async cause => {
    const { document, connections } = room("owner", "editor")
    let resolve!: (users: Member[]) => void
    const held = new Promise<Member[]>(done => { resolve = done })
    const lookup = vi.fn(async (_actors: string[]) => [allowed("owner")]).mockReturnValueOnce(held)
    const gate = new RoomAuthorization(document, lookup)
    const first = gate.check("message")
    await vi.waitFor(() => expect(lookup).toHaveBeenCalledTimes(1))
    const refresh = gate.check(cause === "hint" ? "hint" : "poll")
    if (cause === "join") connections.push({ context: { userId: "new" }, close: vi.fn() })
    resolve([allowed("owner"), allowed("editor")])
    expect([...(await first).allowed]).toEqual(["owner"])
    expect([...(await refresh).allowed]).toEqual(["owner"])
    expect(lookup).toHaveBeenNthCalledWith(2, connections.map(c => c.context.userId))
    expect(connections[1].close).toHaveBeenCalled()
    if (cause === "join") expect(connections[2].close).toHaveBeenCalled()
  })

  it.each(["reject", "timeout"])("fails closed when PostgreSQL checks %s", async mode => {
    vi.useFakeTimers()
    const { document, connections } = room("a", "b")
    const gate = new RoomAuthorization(document, async () => {
      if (mode === "reject") throw new Error("offline")
      return new Promise<Member[]>(() => undefined)
    })
    const result = gate.check("message")
    await vi.advanceTimersByTimeAsync(751)
    expect((await result).allowed.size).toBe(0)
    for (const peer of connections) expect(peer.close).toHaveBeenCalledWith({ code: 1011, reason: "Document unavailable" })
  })
})
