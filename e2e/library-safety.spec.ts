import { randomUUID } from "node:crypto"
import { expect, test, type Page } from "@playwright/test"

const base = process.env.NEXT_PUBLIC_BASE_PATH ?? ""
const project = (id: string) => ({ id, name: "Project " + id })
const projects = [project("A"), project("B")]

async function openLibrary(page: Page) {
  await page.route("**/api/documents/projects", route => route.fulfill({ json: { projects } }))
  await page.goto(base + "/")
  await page.getByRole("button", { name: /^(跳过|Skip)$/ }).click()
  await page.getByRole("button", { name: "文献库", exact: true }).click()
  const panel = page.locator("aside").filter({ hasText: "项目文献库" })
  const selector = panel.getByRole("combobox").first()
  await selector.selectOption("A")
  return { panel, selector }
}

test.beforeEach(() => {
  test.skip(process.env.SCHOLAR_TEST_JOB_BROWSER !== "1", "Requires a disposable application database")
})

const limits = { nextCursor: null, fileHosting: true, maxJsonBytes: 200000 }
test("[L2-switch] late project responses cannot change the visible query, copied evidence or submitted scope", async ({ page }) => {
  await page.setViewportSize({ width: 390, height: 844 })
  const delayed = Promise.withResolvers<void>()
  const started = Promise.withResolvers<void>()
  const closed = Promise.withResolvers<void>()
  const clipboard: string[] = []
  await page.exposeFunction("captureTable", (value: string) => { clipboard.push(value) })
  await page.addInitScript(() => Object.defineProperty(navigator, "clipboard", {
    value: { writeText: (value: string) => (window as unknown as { captureTable: (s: string) => void }).captureTable(value) },
  }))
  await page.route("**/api/documents?*", route => route.fulfill({ json: { ...limits, counts: { ready: 1 }, items: [] } }))
  await page.route("**/api/documents/search", async route => {
    const { projectId } = route.request().postDataJSON()
    if (projectId === "A") {
      started.resolve()
      await delayed.promise
    }
    const hit = {
      source_id: "1", chunkId: "chunk-" + projectId, documentId: "doc-" + projectId, title: "Paper " + projectId,
      pageBasis: "estimated", page: 2, sectionTitle: "Methods", snippet: "Snippet from " + projectId,
      url: base + "/api/documents/doc-" + projectId + "/preview?chunkId=chunk-" + projectId,
    }
    try { await route.fulfill({ json: { hits: [hit], retrievalMode: "fts-only" } }) }
    finally { if (projectId === "A") closed.resolve() }
  })
  const { panel, selector } = await openLibrary(page)
  const query = panel.getByPlaceholder("检索已入库文献")
  const submit = panel.getByRole("button", { name: "检索", exact: true })
  await query.fill("same query")
  await submit.click()
  await started.promise
  await selector.selectOption("B")
  await expect(query).toHaveValue("")
  await query.fill("same query")
  await submit.click()
  await expect(panel.getByText("Snippet from B")).toBeVisible()
  delayed.resolve()
  await closed.promise
  await query.fill("not submitted")
  await expect(panel.getByText(/“same query”/)).toBeVisible()
  await expect(panel.getByText("Snippet from A")).toHaveCount(0)
  await expect(panel.getByText("本次仅全文检索。")).toBeVisible()
  await panel.getByRole("button", { name: "复制方法对比表" }).click()
  await expect.poll(() => clipboard.length).toBe(1)
  expect(clipboard[0]).toContain("Paper B")
  expect(clipboard[0]).toContain("约第 2 页")
  expect(clipboard[0]).not.toMatch(/Paper A|\/api\/documents/)
  await panel.getByRole("button", { name: "关闭" }).click()
  const submissions: string[] = []
  await page.route("**/api/agent/jobs", route => {
    submissions.push(route.request().postDataJSON().projectId)
    return route.fulfill({ status: 422, json: { error: "FixtureStop" } })
  })
  await page.getByPlaceholder(/输入任务|Type a task/).fill("hello")
  await page.getByRole("button", { name: "send", exact: true }).click()
  await expect.poll(() => submissions).toEqual(["B"])
  await page.getByRole("button", { name: "项目已选" }).click()
  await expect(selector).toHaveValue("B")
  await expect(panel.getByText("Snippet from B")).toHaveCount(0)
  await expect(query).toHaveValue("")
})

for (const boundary of ["signed", "uploaded", "confirmed"]) {
  test(`[L1-${boundary}] an interrupted upload is recovered by its original id at ${boundary}`, async ({ page }) => {
    const id = randomUUID()
    const file = { name: "fixture.txt", mimeType: "text/plain", buffer: Buffer.from("synthetic") }
    let status = ""
    let uploads = 0
    let accepted = 0
    let signings = 0
    const confirmations: string[] = []
    await page.route("**/api/documents?*", route => route.fulfill({ json: {
      ...limits, counts: status ? { [status]: 1 } : {},
      items: status ? [{ id, title: file.name, status, generation: 0, canConfirm: status === "uploading" }] : [],
    } }))
    await page.route("**/api/documents/upload-url", route => {
      signings++
      status = "uploading"
      return route.fulfill({ json: { id, uploadUrl: base + "/fixture-object/" + id, headers: { "Content-Type": "text/plain" } } })
    })
    await page.route("**/fixture-object/*", route => {
      if (boundary === "signed") return route.abort()
      uploads++
      if (boundary === "uploaded") return route.abort()
      return route.fulfill({ status: 200, body: "" })
    })
    await page.route("**/api/documents/ingest", route => {
      confirmations.push(route.request().postDataJSON().id)
      if (!uploads) return route.fulfill({ status: 409, json: { error: "Upload not available" } })
      if (status === "uploading") { accepted++; status = "queued" }
      if (boundary === "confirmed") return route.abort()
      return route.fulfill({ status: 202, json: { status } })
    })
    const { panel } = await openLibrary(page)
    const picker = panel.locator("input[type=file]")
    await expect(picker).toBeEnabled()
    await picker.setInputFiles(file)
    await expect(panel.getByRole("status")).toContainText("请求未确认")
    await page.reload()
    await page.getByRole("button", { name: "文献库", exact: true }).click()
    await panel.getByRole("combobox").first().selectOption("A")
    const recover = panel.getByRole("button", { name: "确认已上传的对象" })
    await expect(panel.getByText(file.name)).toBeVisible()
    if (boundary !== "confirmed") await recover.click()
    if (boundary === "signed") {
      await expect(panel.getByRole("status")).toContainText("对象暂不可用")
      await expect(recover).toBeVisible()
    } else {
      await expect(panel.getByRole("listitem")).toContainText("已排队")
      await expect(recover).toHaveCount(0)
    }
    expect(signings).toBe(1)
    expect(accepted).toBe(boundary === "signed" ? 0 : 1)
    expect(confirmations).toEqual([id])
  })
}
