import { createServer } from "node:http"
import { test, expect } from "@playwright/test"

test("[J1-refresh] cloud Agent chat reconnects after a reload and persists the final answer and Canvas", async ({ page }) => {
  test.skip(process.env.SCHOLAR_TEST_JOB_BROWSER !== "1", "Requires the disposable PostgreSQL and fixture upstream")
  const prefix = process.env.NEXT_PUBLIC_BASE_PATH ?? ""
  const fixturePort = Number(process.env.SCHOLAR_TEST_OLLAMA_PORT ?? 55471)
  let executions = 0
  let upstreamClosed!: (value: boolean) => void
  const upstreamAborted = new Promise<boolean>(resolve => { upstreamClosed = resolve })
  let complete!: () => void
  const completion = new Promise<void>(resolve => { complete = resolve })
  const fixture = createServer(async (req, res) => {
    if (req.method !== "POST" || !req.url?.endsWith("/chat")) {
      res.writeHead(404).end()
      return
    }
    for await (const _chunk of req) { /* drain request */ }
    const execution = ++executions
    res.setHeader("content-type", "application/x-ndjson")
    const piece = (content: string, done: boolean) => JSON.stringify({
      model: "llama3.1", created_at: new Date().toISOString(), message: { role: "assistant", content },
      done, ...(done ? { done_reason: "stop", eval_count: 12, prompt_eval_count: 20 } : {}),
    }) + "\n"
    if (execution === 2) res.once("close", () => upstreamClosed(!res.writableFinished))
    res.write(piece("Agent job first chunk.", false))
    if (execution === 2) return
    await completion
    res.write(piece(' <scholar-canvas title="Fixture methods">完整的研究方法</scholar-canvas>', false))
    res.end(piece("", true))
  })
  await new Promise<void>((resolve, reject) => {
    fixture.once("error", reject)
    fixture.listen(fixturePort, "127.0.0.1", resolve)
  })

  try {
    await page.setViewportSize({ width: 390, height: 844 })
    await page.goto(prefix + "/")
    await page.getByRole("button", { name: /^(跳过|Skip)$/ }).click()
    await page.getByPlaceholder(/输入任务|Type a task/).fill("hello")
    const [response] = await Promise.all([
      page.waitForResponse(response =>
        response.request().method() === "POST" && new URL(response.url()).pathname === prefix + "/api/agent/jobs"),
      page.getByRole("button", { name: "send", exact: true }).click(),
    ])
    expect(response.status()).toBe(202)
    const job = await response.json() as { jobId: string; streamUrl: string }
    expect(job.streamUrl).toBe(prefix + "/api/agent/jobs/" + job.jobId + "/stream")
    await expect(page.getByText("Agent job first chunk.", { exact: true })).toBeVisible()

    await page.reload()
    await expect(page.getByText("Agent job first chunk.", { exact: true })).toBeVisible()
    complete()
    const workspace = page.getByRole("navigation", { name: "Mobile workspace" })
    await workspace.getByRole("button", { name: "画布" }).click()
    await expect(page.getByText("Fixture methods", { exact: true }).filter({ visible: true }).first()).toBeVisible()
    await expect(page.getByText("完整的研究方法", { exact: true }).filter({ visible: true }).first()).toBeVisible()
    await workspace.getByRole("button", { name: "对话" }).click()
    await expect(page.getByRole("button", { name: "send", exact: true })).toBeVisible()
    expect(executions).toBe(1)
    await expect(page.getByTestId("citation-check")).toContainText(/未发现正文引文|No in-text citations/)
    await page.reload()
    await expect(page.getByTestId("citation-check")).toContainText(/未发现正文引文|No in-text citations/)

    const id = new URL(page.url()).searchParams.get("c")
    expect(id).toBeTruthy()
    const persisted = await page.request.get(prefix + "/api/conversations/" + id + "?canvas=1")
    expect(persisted.ok()).toBeTruthy()
    expect(await persisted.json()).toMatchObject({
      messages: [
        { role: "user", content: "hello" },
        { role: "assistant", content: expect.stringContaining("SK_CANVAS"),
          metadata: { citation: { verificationKind: "no_body_keys", bodyChecked: 0 }, canvas: { generatedVersion: 1 } } },
      ],
      activeDocument: { title: "Fixture methods", content: "完整的研究方法" },
    })

    await page.getByPlaceholder(/输入任务|Type a task/).fill("hi")
    await page.getByRole("button", { name: "send", exact: true }).click()
    await expect.poll(() => executions).toBe(2)
    for (const suffix of ["/messages", ""]) {
      const removal = await page.request.delete(prefix + "/api/conversations/" + id + suffix)
      expect(removal.status()).toBe(409)
      expect(await removal.json()).toMatchObject({ code: "ACTIVE_CONVERSATION_JOBS", count: 1 })
    }
    await page.getByRole("button", { name: "stop", exact: true }).click()
    await expect(page.getByText(/已停止生成|Generation stopped/)).toBeVisible()
    await expect.poll(() => Promise.race([
      upstreamAborted,
      new Promise<boolean>(resolve => setTimeout(() => resolve(false), 50)),
    ])).toBe(true)
  } finally {
    complete()
    fixture.closeAllConnections()
    await new Promise<void>((resolve, reject) => fixture.close(error => error ? reject(error) : resolve()))
  }
})

for (const clearCache of [true, false]) {
  test(`[J2-${clearCache ? "cleared" : "completed"}] an accepted job survives three lost replies ${clearCache ? "and a cleared tab" : "after completion"}`, async ({ page }) => {
    test.skip(process.env.SCHOLAR_TEST_JOB_BROWSER !== "1", "Disposable local services required")
    const prefix = process.env.NEXT_PUBLIC_BASE_PATH ?? ""
    let executions = 0
    let release!: () => void
    const barrier = new Promise<void>(resolve => { release = resolve })
    const fixture = createServer(async (req, res) => {
      if (req.method !== "POST" || !req.url?.endsWith("/chat")) return res.writeHead(404).end()
      for await (const _chunk of req) { /* drain */ }
      executions++
      res.setHeader("content-type", "application/x-ndjson")
      const chunk = (content: string, done: boolean) => JSON.stringify({
        model: "llama3.1", created_at: new Date().toISOString(), message: { role: "assistant", content },
        done, ...(done ? { done_reason: "stop", eval_count: 6, prompt_eval_count: 8 } : {}),
      }) + "\n"
      res.write(chunk("Recovered reply", false))
      if (clearCache) await barrier
      res.end(chunk("", true))
    })
    await new Promise<void>((resolve, reject) => {
      fixture.once("error", reject)
      fixture.listen(Number(process.env.SCHOLAR_TEST_OLLAMA_PORT ?? 55471), "127.0.0.1", resolve)
    })
    try {
      const accepted: { key: string; jobId: string; assistant: string }[] = []
      await page.route("**/api/agent/jobs", async route => {
        const req = route.request()
        if (req.method() !== "POST") return route.continue()
        const response = await route.fetch()
        expect(response.status()).toBe(202)
        const { jobId } = await response.json()
        accepted.push({ key: req.headers()["idempotency-key"], jobId, assistant: req.postDataJSON().assistantMessageId })
        await route.fulfill({ status: 503, json: { error: "FixtureResponseLost" } })
      })
      await page.goto(prefix + "/")
      await page.getByRole("button", { name: /^(跳过|Skip)$/ }).click()
      await page.getByPlaceholder(/输入任务|Type a task/).fill("hello")
      await page.getByRole("button", { name: "send", exact: true }).click()
      await expect.poll(() => accepted.length).toBe(3)
      const [first] = accepted
      expect(first.key).toBeTruthy()
      expect(first.key).toBe(first.assistant)
      expect(accepted).toEqual([first, first, first])
      const id = new URL(page.url()).searchParams.get("c")
      expect(id).toBeTruthy()
      const url = prefix + "/api/conversations/" + id
      if (clearCache) {
        await expect(page.getByText(/提交结果待确认|恢复连接|Recovered reply/).first()).toBeVisible()
        await page.evaluate(() => sessionStorage.clear())
        await page.reload()
        await expect(page.getByText(/发现.*任务/)).toBeVisible()
        await page.getByRole("button", { name: "恢复连接" }).click()
        await expect(page.getByText("Recovered reply", { exact: true })).toBeVisible()
        release()
      }
      await expect(page.getByTestId("citation-check")).toBeVisible()
      await expect(page.getByText("Recovered reply", { exact: true })).toHaveCount(1)
      const list = await page.request.get(url + "/jobs")
      expect(list.headers()["cache-control"]).toContain("no-store")
      expect((await list.json()).items).toEqual([expect.objectContaining({
        jobId: first.jobId, assistantMessageId: first.assistant, status: "done", attempt: 1,
      })])
      expect((await (await page.request.get(url)).json()).messages).toMatchObject([
        { role: "user", content: "hello" }, { id: first.assistant, role: "assistant", content: "Recovered reply" },
      ])
      expect(accepted).toHaveLength(3)
      expect(executions).toBe(1)
    } finally {
      release()
      fixture.closeAllConnections()
      await new Promise<void>((resolve, reject) => fixture.close(error => error ? reject(error) : resolve()))
    }
  })
}
