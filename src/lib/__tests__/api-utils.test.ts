import { describe, expect, it } from "vitest"
import { jsonError, jsonOk, parseJsonBody, readBoundedBytesDetailed } from "@/lib/api-utils"

describe("api-utils", () => {
  it("jsonOk wraps data with 200", async () => {
    const res = jsonOk({ ok: true })
    expect(res.status).toBe(200)
    await expect(res.json()).resolves.toEqual({ ok: true })
  })

  it("jsonError returns message and status", async () => {
    const res = jsonError("bad", 400)
    expect(res.status).toBe(400)
    await expect(res.json()).resolves.toEqual({ error: "bad" })
  })

  it("parseJsonBody returns null on invalid json", async () => {
    const req = new Request("http://localhost", {
      method: "POST",
      body: "not-json",
    })
    await expect(parseJsonBody(req)).resolves.toBeNull()
  })

  it("bounds a streamed body without Content-Length and cancels once oversized", async () => {
    let sent = 0
    let cancelled = false
    const body = new ReadableStream<Uint8Array>({
      pull(controller) {
        if (sent >= 32) {
          controller.close()
          return
        }
        sent += 4
        controller.enqueue(new Uint8Array(4))
      },
      cancel() {
        cancelled = true
      },
    })
    const req = new Request("http://localhost/upload", {
      method: "POST",
      body,
      duplex: "half",
    } as RequestInit)

    await expect(readBoundedBytesDetailed(req, 8)).resolves.toEqual({ ok: false, reason: "too_large" })
    expect(cancelled).toBe(true)
    expect(sent).toBeLessThan(32)
  })
})
