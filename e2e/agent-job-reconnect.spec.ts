import { createServer } from "node:http"
import { test, expect } from "@playwright/test"

test("cloud Agent chat reconnects after a reload and persists the final answer and Canvas", async ({ page }) => {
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
    await expect(page.getByText("Fixture methods", { exact: true }).first()).toBeVisible()
    await expect(page.getByText("完整的研究方法", { exact: true }).first()).toBeVisible()
    await expect(page.getByRole("button", { name: "send", exact: true })).toBeVisible()
    expect(executions).toBe(1)

    const id = new URL(page.url()).searchParams.get("c")
    expect(id).toBeTruthy()
    const persisted = await page.request.get(prefix + "/api/conversations/" + id + "?canvas=1")
    expect(persisted.ok()).toBeTruthy()
    expect(await persisted.json()).toMatchObject({
      messages: [
        { role: "user", content: "hello" },
        { role: "assistant", content: expect.stringContaining("SK_CANVAS") },
      ],
      activeDocument: { title: "Fixture methods", content: "完整的研究方法" },
    })

    await page.getByPlaceholder(/输入任务|Type a task/).fill("hi")
    await page.getByRole("button", { name: "send", exact: true }).click()
    await expect.poll(() => executions).toBe(2)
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
