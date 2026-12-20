import { readFile } from "node:fs/promises"
import { randomUUID } from "node:crypto"
import { test, expect, type APIRequestContext, type Page } from "@playwright/test"

const base = process.env.NEXT_PUBLIC_BASE_PATH ?? ""
const api = base + "/api/conversations"
const task = /输入任务|Type a task/
test.beforeEach(() => {
  test.skip(process.env.SCHOLAR_TEST_JOB_BROWSER !== "1", "Requires a disposable application database")
})

async function create(request: APIRequestContext, title: string, content?: string) {
  const response = await request.post(api)
  expect(response.status()).toBe(201)
  const { id } = await response.json()
  expect((await request.patch(api + "/" + id, { data: { title } })).ok()).toBe(true)
  if (content) {
    const message = await request.post(api + "/" + id + "/messages", { data: { role: "user", content } })
    expect(message.status()).toBe(201)
  }
  return id as string
}

async function open(page: Page, id = "") {
  await page.goto(base + "/" + (id ? "?c=" + id : ""))
  await page.getByRole("button", { name: /^(跳过|Skip)$/ }).click()
  await expect(page.getByPlaceholder(task)).toBeVisible()
}

test("[C1-reload] a failed conversation has no previous answer or composer, retry restores only its own draft", async ({ page }) => {
  const seed = randomUUID().slice(-8)
  const a = await create(page.request, "conversation-A-" + seed, "first-answer-" + seed)
  const b = await create(page.request, "conversation-B-" + seed, "second-answer-" + seed)
  const first = page.getByText("first-answer-" + seed, { exact: true })
  await open(page, a)
  await expect(page.getByText(/服务器执行|Run by server/).first()).toBeVisible()
  await expect(page.getByTestId("chat-provider")).not.toContainText(/本地引擎|Local engine/)
  await expect(first).toBeVisible()
  await page.getByPlaceholder(task).fill("draft-A-" + seed)
  await page.route("**/api/conversations/" + b + "?canvas=1", route => route.fulfill({ status: 503, json: { error: "FixtureUnavailable" } }), { times: 1 })
  await page.getByText("conversation-B-" + seed, { exact: true }).first().click()
  const retry = page.getByRole("button", { name: /^(重试|Retry)$/ })
  await expect(retry).toBeVisible()
  await expect(first).toHaveCount(0)
  await expect(page.getByPlaceholder(task)).toHaveCount(0)
  await retry.click()
  await expect(page.getByText("second-answer-" + seed, { exact: true })).toBeVisible()
  await expect(page.getByPlaceholder(task)).toHaveValue("")
  await page.getByText("conversation-A-" + seed, { exact: true }).first().click()
  await expect(first).toBeVisible()
  await expect(page.getByPlaceholder(task)).toHaveValue("draft-A-" + seed)
})

test("[C2-conflict] two editors preserve a stale draft, distinguish identical titles, and save a separate copy", async ({ page, context }) => {
  const id = await create(page.request, "editing-" + randomUUID().slice(-6))
  const url = api + "/" + id + "/documents"
  const make = async (content: string) => {
    const r = await page.request.post(url, { data: { title: "Same title", content, clientDraftId: randomUUID() } })
    expect(r.status()).toBe(201)
    return (await r.json()).id as string
  }
  const first = await make("original text")
  const other = await make("other text")
  const tab = await context.newPage()
  await open(page, id)
  await tab.goto(base + "/?c=" + id)
  const edit = async (p: Page, doc: string, content: string) => {
    await p.getByRole("button", { name: /会话文稿|Documents/ }).first().click()
    await p.getByRole("dialog").getByRole("button", { name: new RegExp(doc.slice(-6)) }).click()
    const editor = p.getByTestId("scholar-canvas-scroll").locator('[contenteditable="true"]').first()
    await expect(editor).toContainText(content)
    return editor
  }
  const editor = await edit(page, first, "original text")
  const stale = await edit(tab, first, "original text")
  const write = (p: Page) => p.waitForResponse(r => r.request().method() === "PATCH" && r.url().endsWith("/documents/" + first))
  const response = write(page)
  await editor.fill("first saved version")
  expect((await response).status()).toBe(200)
  const conflict = write(tab)
  await stale.fill("second draft")
  expect((await conflict).status()).toBe(409)
  await expect(stale).toContainText("second draft")
  const copy = tab.waitForResponse(r => r.request().method() === "POST" && r.url().endsWith("/documents"))
  await tab.getByRole("button", { name: /另存副本|Save a copy/ }).click()
  const copied = await copy
  expect(copied.status()).toBe(201)
  const separate = await copied.json()
  expect(separate.id).not.toBe(first)
  expect(separate.content).toContain("second draft")
  const read = async (doc: string) => (await page.request.get(url + "/" + doc)).json()
  expect(await read(first)).toMatchObject({ version: 2, content: expect.stringContaining("first saved version") })
  expect(await read(other)).toMatchObject({ version: 1, content: "other text" })
  await expect(edit(page, other, "other text")).resolves.toBeDefined()
})

test("[C7-memory] a memory draft sends only one loopback model request and never writes conversation or library data", async ({ page }) => {
  const local = "http://127.0.0.1:57139"
  await page.addInitScript(endpoint => {
    localStorage.setItem("scholarkernel-agent-store", JSON.stringify({ version: 5, state: {
      settings: { behavior: { localOnly: true }, inference: { maxTokens: 256 } },
      providers: { active: { providerId: "ollama", model: "fixture", baseUrl: endpoint } },
    } }))
  }, local)
  const writes: string[] = []
  const calls: { url: string; limit: number }[] = []
  page.on("request", req => {
    const path = new URL(req.url()).pathname
    if (/\/api\/(?:agent|conversations|documents|projects|collaboration|proxy)(?:\/|$)/.test(path) &&
        !["GET", "OPTIONS", "HEAD"].includes(req.method())) writes.push(req.method() + " " + path)
  })
  await page.route(local + "/**", async route => {
    const req = route.request()
    const headers = { "access-control-allow-origin": "*", "access-control-allow-headers": "*", "access-control-allow-private-network": "true" }
    if (req.method() === "OPTIONS") return route.fulfill({ status: 204, headers })
    if (req.method() !== "POST") return route.fulfill({ status: 200, json: { models: [] }, headers })
    calls.push({ url: req.url(), limit: req.postDataJSON().options.num_predict })
    const data = { model: "fixture", created_at: new Date().toISOString(), message: { role: "assistant", content: "local synthetic answer" },
      done: true, done_reason: "stop", eval_count: 4, prompt_eval_count: 4 }
    await route.fulfill({ contentType: "application/x-ndjson", headers, body: JSON.stringify(data) + "\n" })
  })
  await open(page)
  await expect(page.getByText(/仅内存|Memory only/).first()).toBeVisible()
  await expect(page.getByTestId("chat-provider")).toContainText(/Ollama\s*\/\s*fixture/)
  const input = page.getByPlaceholder(task)
  await input.fill("请总结这段文字，仅限本机测试")
  await page.getByRole("button", { name: "send", exact: true }).click()
  await expect(page.getByText("local synthetic answer", { exact: true })).toBeVisible()
  await expect(page.getByTestId("citation-check")).toBeVisible()
  expect(calls).toEqual([{ url: local + "/api/chat", limit: 256 }])
  await input.fill("请搜索论文")
  await page.getByRole("button", { name: "send", exact: true }).click()
  await expect(input).toHaveValue("请搜索论文")
  expect(calls).toHaveLength(1)
  expect(writes).toEqual([])
  expect(await page.evaluate(() => JSON.stringify([localStorage, sessionStorage]).includes("local synthetic answer"))).toBe(false)
})

test("[C4-download] each message opens and downloads its own latest document, with no fallback on denied access", async ({ page }) => {
  const id = await create(page.request, "linked-" + randomUUID().slice(-6))
  const url = api + "/" + id
  const title = "Same title"
  const marker = "⟦SK_CANVAS:" + JSON.stringify({ title, charCount: 8, streaming: false }) + "⟧"
  const createCard = async (content?: string) => {
    const messageId = randomUUID()
    const message = await page.request.post(url + "/messages", {
      data: { id: messageId, role: "assistant", content: marker, metadata: { canvas: { documentId: "untrusted", generatedVersion: 1 } } },
    })
    expect(message.status()).toBe(201)
    if (!content) return
    const r = await page.request.post(url + "/documents", { data: { messageId, title, content, clientDraftId: randomUUID() } })
    expect(r.status()).toBe(201)
    return (await r.json()).id as string
  }
  const a = await createCard("marker-A")
  const b = await createCard("marker-B")
  await createCard()
  expect((await page.request.patch(url + "/documents/" + a, { data: { content: "latest-A", baseVersion: 1 } })).status()).toBe(200)
  await open(page, id)
  await page.reload()
  const cards = page.getByTestId("canvas-chat-placeholder-card")
  await expect(cards).toHaveCount(3)
  const view = (i: number) => cards.nth(i).getByRole("button", { name: /查看文档|View document/ })
  const download = (i: number) => cards.nth(i).getByRole("button", { name: /下载已保存版本|Download saved version/ })
  const editor = page.getByTestId("scholar-canvas-scroll").locator("[contenteditable=true]").first()
  for (const i of [1, 0]) {
    await view(i).click()
    await expect(editor).toContainText(i ? "marker-B" : "latest-A")
    const ready = page.waitForEvent("download")
    await download(1 - i).click()
    const artifact = await ready
    expect(artifact.suggestedFilename()).toContain((i ? a : b)!.slice(-6))
    expect(await readFile(await artifact.path(), "utf8")).toBe(i ? "latest-A" : "marker-B")
    await expect(editor).toContainText(i ? "marker-B" : "latest-A")
  }
  await expect(page.getByText(/生成时 v1|Generated at v1/).first()).toBeVisible()
  await expect(download(2)).toHaveCount(0)
  await view(2).click()
  await expect(page.getByRole("dialog").getByRole("button", { name: new RegExp(b!.slice(-6)) })).toBeVisible()
  await page.getByRole("dialog").getByRole("button", { name: "Close" }).click()
  let downloads = 0
  page.on("download", () => { downloads++ })
  await page.route("**/documents/" + b, route => route.fulfill({ status: 404, json: { error: "Not found" } }))
  await download(1).click()
  await expect(page.getByText(/未找到可用文稿|No document available/).first()).toBeVisible()
  await view(1).click()
  await expect(editor).toContainText("latest-A")
  expect(downloads).toBe(0)
})

test("[C5-import] conversation backup resumes the same batch after the second receipt is lost", async ({ page }) => {
  const prefix = randomUUID()
  const ids = [await create(page.request, prefix + "-1", "keep-1"), await create(page.request, prefix + "-2", "keep-2")]
  await page.route("**/api/conversations", async route => {
    if (route.request().method() !== "GET") return route.continue()
    const list = await (await route.fetch()).json()
    await route.fulfill({ json: list.filter((item: { id: string }) => ids.includes(item.id)) })
  })
  await open(page)
  await page.getByRole("button", { name: /^(设置|Settings)$/ }).first().click()
  await page.getByText(/^(数据与安全|Data & security)$/).first().click()
  await page.getByTestId("conversation-backup-pass").fill(randomUUID())
  const downloaded = page.waitForEvent("download")
  await page.getByTestId("conversation-export").click()
  const backup = await (await downloaded).path()
  const received: { id: string; batch: string; index: number; replay: boolean }[] = []
  await page.route("**/api/conversations/import", async route => {
    const { index, batch } = route.request().postDataJSON()
    const response = await route.fetch()
    expect(response.ok()).toBe(true)
    const { id, replay } = await response.json()
    received.push({ id, batch, index, replay })
    if (received.length === 2) return route.abort()
    await route.fulfill({ response })
  })
  page.on("dialog", async dialog => {
    expect(dialog.message()).toContain("2 个新会话")
    expect(dialog.message()).toContain("不含画布")
    await dialog.accept()
  })
  await page.getByTestId("conversation-import").setInputFiles(backup)
  await expect(page.getByText(/已确认 1\/2/)).toBeVisible()
  await page.getByTestId("conversation-import").setInputFiles(backup)
  await expect.poll(() => received.length).toBe(4)
  await expect(page.getByText(/对话库已恢复|Conversations restored/)).toBeVisible()
  expect(new Set(received.map(r => r.batch)).size).toBe(1)
  expect(received.map(r => r.replay)).toEqual([false, false, true, true])
  expect(received.map(r => r.index)).toEqual([0, 1, 0, 1])
  expect(received.slice(0, 2).map(r => r.id)).toEqual(received.slice(2).map(r => r.id))
  expect(new Set([...ids, ...received.map(r => r.id)]).size).toBe(4)
  const read = async (id: string) => (await (await page.request.get(api + "/" + id)).json()).messages
  const original = await Promise.all(ids.map(read))
  const restored = await Promise.all(received.slice(0, 2).map(r => read(r.id)))
  expect(original.map(rows => rows[0].content)).toEqual(["keep-1", "keep-2"])
  expect(restored.map(rows => rows[0].content).sort()).toEqual(["keep-1", "keep-2"])
  expect(new Set([...original, ...restored].flat().map(row => row.id)).size).toBe(4)
})

test("[R5-consent] declining a hold keeps the draft and a stale quote never auto-retries", async ({ page }) => {
  const id = await create(page.request, "quote-" + randomUUID().slice(-6))
  await page.route("**/api/settings", async route => {
    const response = await route.fetch()
    await route.fulfill({ response, json: { ...await response.json(), hosted: true } })
  })
  let submissions = 0
  const headers: string[] = []
  await page.route("**/api/agent/jobs", async route => {
    submissions++
    headers.push(route.request().headers()["x-scholar-reservation"])
    expect(route.request().postDataJSON().userInput).toContain("Synthetic Consent Study")
    await route.fulfill(submissions === 1
      ? { status: 428, json: { error: "ReservationRequired" } }
      : { status: 503, json: { error: "HostedChargesDisabled" } })
  })
  const loaded = page.waitForResponse(r => r.url().endsWith("/api/settings"))
  await open(page, id)
  await loaded
  const composer = page.getByPlaceholder(task)
  const send = page.getByRole("button", { name: "send", exact: true })
  const badge = page.getByText(/已载入 1 篇参考文献上下文|Loaded 1 reference/)
  await page.locator('input[accept=".bib,.ris,.txt"]').setInputFiles({
    name: "fixture.bib", mimeType: "text/plain", buffer: Buffer.from("@article{example, title={Synthetic Consent Study}, year={2026}}"),
  })
  await expect(badge).toBeVisible()
  await composer.fill("synthetic budget test")
  const confirmations: string[] = []
  page.on("dialog", async dialog => {
    confirmations.push(dialog.message())
    if (confirmations.length === 1) await dialog.dismiss()
    else await dialog.accept()
  })
  await send.click()
  await expect.poll(() => confirmations.length).toBe(1)
  expect(confirmations[0]).toMatch(/USD \d+\.\d{6}/)
  expect(confirmations[0]).toMatch(/余额可能为负|negative balance/)
  await expect(composer).toHaveValue("synthetic budget test")
  expect(submissions).toBe(0)
  await send.click()
  await expect(page.getByText(/预留条件有变化|Reservation terms have changed/)).toBeVisible()
  await expect(composer).toHaveValue("synthetic budget test")
  await expect(badge).toBeVisible()
  expect(headers[0]).toMatch(/:actual$/)
  expect(submissions).toBe(1)
  await send.click()
  await expect(page.getByText(/未开放托管收费任务|Paid hosted jobs are disabled/)).toBeVisible()
  await expect(badge).toBeVisible()
  await expect(composer).toHaveValue("synthetic budget test")
  expect(submissions).toBe(2)
  const detail = await page.request.get(api + "/" + id)
  expect((await detail.json()).messages).toEqual([])
})

test("[R6-metrics] an unfinished attempt, failed refresh and reconnection never show a stale settled balance", async ({ page }) => {
  let state: "review" | "offline" | "settled" = "review"
  await page.route("**/api/user/billing-metrics", async route => {
    if (state === "offline") return route.fulfill({ status: 503, json: { error: "unavailable" } })
    const pending = state === "review"
    const attempt = {
      executionAttempt: 1, usageMicroUsd: pending ? null : "450", settledMicroUsd: pending ? null : "450",
      measurementState: pending ? "review" : "confirmed", modelCount: 1, unconfirmedCalls: pending ? 2 : 0,
    }
    await route.fulfill({ json: {
      tokenUsed: 10, tokenQuota: 500, totalSpent: 0, usagePercent: 2,
      credits: { availableMicroUsd: pending ? "9000000" : "8999550", heldMicroUsd: "0" },
      unconfirmedCalls: attempt.unconfirmedCalls,
      recentJobs: [{ ...attempt, jobId: "fixture-audit123", ttftMs: 17, modelUsed: "fixture",
        attemptCount: 1, settledAttemptCount: pending ? 0 : 1, attempts: [attempt] }],
    } })
  })
  await open(page)
  const item = page.locator("details").filter({ hasText: "audit123" })
  await expect(item).toContainText(/待核对|Review/)
  await item.locator("summary").click()
  await expect(item).toContainText(/2 次未确认|2 unconfirmed/)
  await expect(page.getByText(/\$9\.000000/)).toBeVisible()
  state = "offline"
  await page.evaluate(() => window.dispatchEvent(new Event("online")))
  await expect(page.getByText(/账单暂不可用|Billing unavailable/)).toBeVisible()
  await expect(item).toHaveCount(0)
  await expect(page.getByText(/\$9\.000000/)).toHaveCount(0)
  state = "settled"
  await page.evaluate(() => window.dispatchEvent(new Event("online")))
  await expect(page.getByText(/\$8\.999550/)).toBeVisible()
  await expect(item).toContainText(/已计量|Measured/)
  await expect(item).toContainText(/\$0\.000450/)
  await expect(page.getByText(/账单暂不可用|Billing unavailable/)).toHaveCount(0)
})

test("[UX-compact] narrow workspaces keep composer, navigation, library and document actions reachable", async ({ page }) => {
  const id = await create(page.request, "compact-" + randomUUID().slice(-6))
  const url = api + "/" + id + "/documents"
  const doc = await page.request.post(url, {
    data: { title: "长标题工作区".repeat(8), content: "First text", clientDraftId: randomUUID() },
  })
  expect(doc.status()).toBe(201)
  const docId = (await doc.json()).id as string
  await page.setViewportSize({ width: 320, height: 568 })
  await open(page, id)
  const input = page.getByPlaceholder(task)
  const send = page.getByRole("button", { name: "send", exact: true })
  const library = page.getByRole("button", { name: "文献库", exact: true })
  await input.fill("Draft on a small screen")
  const checkChat = async () => {
    await expect(input).toHaveValue("Draft on a small screen")
    await expect.poll(() => input.evaluate(e => e.clientWidth)).toBeGreaterThanOrEqual(200)
    await expect(send).toBeInViewport({ ratio: 0.99 })
    await send.click({ trial: true })
    await expect(library).toBeInViewport({ ratio: 0.99 })
  }
  await checkChat()
  await page.getByRole("button", { name: "Open conversation history" }).click()
  const closeNav = page.getByRole("button", { name: "Close navigation" })
  await expect(closeNav).toBeInViewport({ ratio: 0.99 })
  await closeNav.click()
  await page.getByRole("button", { name: /更多操作|More actions/ }).click()
  await expect(page.getByRole("dialog").getByRole("button", { name: /Markdown/ })).toBeVisible()
  await page.keyboard.press("Escape")
  await expect(page.getByRole("dialog")).toHaveCount(0)
  for (const [width, height] of [[320, 568], [844, 390], [820, 1180], [1024, 768]]) {
    await page.setViewportSize({ width, height })
    await checkChat()
    await library.click()
    const panel = page.getByRole("dialog", { name: "项目文献库" })
    await expect.poll(() => panel.evaluate(e => e.clientHeight)).toBeGreaterThan(height * 0.85)
    await expect(panel).toBeInViewport({ ratio: 0.99 })
    await panel.getByRole("button", { name: "关闭" }).click()
    await page.getByRole("button", { name: /会话文稿|Documents/ }).first().click()
    await page.getByRole("dialog").getByRole("button", { name: new RegExp(docId.slice(-6)) }).click()
    const close = page.getByRole("button", { name: /^(关闭画板|Close canvas)$/ })
    await expect(close).toBeInViewport({ ratio: 0.99 })
    const canvas = page.getByTestId("scholar-canvas-scroll")
    const editor = canvas.locator("[contenteditable=true]")
    await expect(canvas).toHaveCount(1)
    await expect(editor).toBeVisible()
    if (width === 320) {
      // Hold the write across four layout changes. No second, hidden editor
      // should exist, and a remount must keep the unconfirmed draft.
      const text = "Saved from a narrow workspace"
      const path = url + "/" + docId
      let release!: () => void
      const gate = new Promise<void>(resolve => { release = resolve })
      let writes = 0
      await page.route("**" + path, async route => {
        if (route.request().method() === "PATCH") {
          writes++
          await gate
        }
        await route.continue()
      })
      const saved = page.waitForResponse(r => r.request().method() === "PATCH" && r.url().endsWith(path))
      try {
        await editor.fill(text)
        await expect.poll(() => writes).toBe(1)
        for (const [w, h] of [[844, 390], [1024, 768], [390, 844], [320, 568]]) {
          await page.setViewportSize({ width: w, height: h })
          await expect(canvas).toHaveCount(1)
          await expect(close).toBeInViewport({ ratio: 0.99 })
          await expect(editor).toBeVisible()
          await expect(editor).toContainText(text)
          await expect(page.getByText(/^(保存中|Saving)$/)).toBeVisible()
          await expect(page.locator("dialog[open]")).toHaveCount(w === 844 ? 1 : 0)
        }
      } finally {
        release()
      }
      expect((await saved).status()).toBe(200)
      await expect(page.getByText(/^(已确认|Confirmed)$/)).toBeVisible()
      expect(writes).toBe(1)
      expect(await (await page.request.get(path)).json()).toMatchObject({ version: 2, content: expect.stringContaining(text) })
      await page.getByRole("button", { name: /核对修订|Compare revisions/ }).click()
      const review = page.getByRole("dialog", { name: /核对修订|Compare revisions/ })
      await expect(review).toContainText("Saved from a narrow workspace")
      await expect(review).toContainText(/尚无修订记录|No revision history/)
      const copy = page.waitForResponse(r => r.request().method() === "POST" && r.url().endsWith("/documents"))
      await review.getByRole("button", { name: /另存 主表正文|Copy Document/ }).click()
      const created = await copy
      expect(created.status()).toBe(201)
      const duplicated = await created.json()
      expect(duplicated.id).not.toBe(docId)
      expect(duplicated.content).toContain("Saved from a narrow workspace")
      await page.keyboard.press("Escape")
    } else {
      await expect(editor).toContainText("Saved from a narrow workspace")
    }
    if (width >= 1024) await checkChat()
    if (width === 820) {
      await expect(page.locator("dialog[open]")).toHaveCount(1)
      await page.getByRole("button", { name: /核对修订|Compare revisions/ }).click()
      await expect(page.locator("dialog[open]")).toHaveCount(2)
      await page.keyboard.press("Escape")
      await expect(page.locator("dialog[open]")).toHaveCount(1)
      await expect(editor).toBeVisible()
      await page.keyboard.press("Escape")
    } else await close.click()
    await expect(canvas).toHaveCount(0)
    await checkChat()
  }
})


test("[J2-approval] a recovered approval stays reachable and a stale decision never accepts the next question", async ({ page }) => {
  const id = await create(page.request, "approval-" + randomUUID().slice(-6))
  const jobId = randomUUID()
  const nodeId = "review"
  const assistantMessageId = randomUUID()
  const question = (attempt: number) => ({
    sessionId: jobId, approvalId: randomUUID(), nodeId, attempt, reason: "Review " + attempt, status: "pending_approval",
  })
  const first = question(1)
  const second = question(2)
  let current = first
  let expireNextRead = false
  const decisions: Record<string, unknown>[] = []
  let reads = 0
  const list = api + "/" + id + "/jobs"
  await page.route("**" + list + "**", route => route.fulfill({ json: {
    items: [{ jobId, attempt: 1, assistantMessageId, status: "waiting_approval", afterSeq: 0,
      provider: { providerId: "ollama", model: "fixture" }, eventSequence: 2, canResume: false }],
    nextCursor: null,
  } }))
  const events = [
    { type: "plan", payload: [{ id: nodeId, type: "peer_review", title: "Review", status: "pending_approval", provider: "cloud" }] },
    { type: "intervention_pending", payload: first },
  ]
  await page.route("**/api/agent/jobs/" + jobId + "/stream", route => {
    const after = Number(route.request().headers()["last-event-id"] ?? 0)
    const frames = events.map((event, index) => "data: " + JSON.stringify({
      ...event, id: String(index + 1), seq: index + 1, ts: new Date().toISOString(),
    }) + "\n\n").slice(after).join("")
    return route.fulfill({ contentType: "text/event-stream", body: frames || ": heartbeat\n\n" })
  })
  await page.route("**/api/agent/intervention**", route => {
    if (route.request().method() === "GET") {
      reads++
      expect(new URL(route.request().url()).searchParams.get("sessionId")).toBe(jobId)
      const checkedAt = Date.now() - 120_000 // server and browser clocks can differ
      const expiresAt = checkedAt + (expireNextRead ? -1 : 60_000)
      return route.fulfill({ json: { ...current, pending: true, checkedAt, expiresAt } })
    }
    decisions.push(route.request().postDataJSON())
    // One device completed the first question during a connection loss.
    // A retry has to read the second decision and ask the user again.
    if (decisions.length === 1) {
      current = second
      return route.abort()
    }
    return route.fulfill({ json: { ok: true } })
  })
  await page.setViewportSize({ width: 320, height: 568 })
  await open(page, id)
  await page.getByRole("button", { name: "恢复连接", exact: true }).click()
  const trigger = page.getByRole("button", { name: /查看待审批|Review pending/ })
  await expect(trigger).toBeInViewport({ ratio: 0.99, timeout: 10_000 })
  await trigger.click()
  const dialog = page.getByRole("dialog", { name: /人类专家干预|Human Expert Intervention/ })
  await expect(dialog).toContainText("Review 1")
  const instructions = dialog.getByRole("textbox")
  await instructions.fill("old decision")
  await page.setViewportSize({ width: 820, height: 1180 })
  await expect(instructions).toHaveValue("old decision")
  await page.keyboard.press("Escape")
  await expect(dialog).toHaveCount(0)
  await expect(page.getByRole("button", { name: "stop", exact: true })).toBeVisible()
  await trigger.click()
  await expect(instructions).toHaveValue("old decision")
  await dialog.getByRole("button", { name: /修正并|Redirect Thinking/ }).click()
  await expect.poll(() => decisions.length).toBe(1)
  expect(decisions[0]).toEqual({ jobId, sessionId: jobId, nodeId, action: "redirect", instruction: "old decision",
    approvalId: first.approvalId, attempt: 1 })
  await expect(dialog).toHaveCount(0)
  await trigger.click()
  await expect(dialog).toContainText("Review 2")
  await expect(instructions).toHaveValue("")
  const approve = dialog.getByRole("button", { name: /批准并|Approve & Continue/ })
  await expect(approve).toBeEnabled()
  expect(decisions).toHaveLength(1)
  expect(reads).toBeGreaterThanOrEqual(2)
  await page.setViewportSize({ width: 844, height: 390 })
  expireNextRead = true
  await approve.click()
  await expect(approve).toBeDisabled()
  const verify = dialog.getByRole("button", { name: /未能确认|Unverified/ })
  await expect(verify).toBeVisible()
  expect(decisions).toHaveLength(1)
  expireNextRead = false
  await verify.click()
  await expect(approve).toBeEnabled()
  await approve.click()
  await expect(trigger).toHaveCount(0)
  expect(decisions).toHaveLength(2)
  expect(decisions[1]).toEqual({ jobId, sessionId: jobId, nodeId, action: "approve",
    approvalId: second.approvalId, attempt: 2 })
})
