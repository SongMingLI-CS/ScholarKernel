import { randomUUID } from "node:crypto"
import { expect, firefox, test, webkit, type Page } from "@playwright/test"

// Three independent Hosted sessions. Opt in only on a disposable local server.
// Do not share a storage state, draft, profile or auth cookie between browsers.
test("[C2-handoff] a disconnected phone preserves its draft across a desktop update and a tablet reads both copies", async ({ browser, baseURL }) => {
  test.skip(process.env.SCHOLAR_TEST_HOSTED !== "1" || process.env.SCHOLAR_TEST_HANDOFF !== "1", "Needs isolated Hosted data and all three engines")
  test.setTimeout(120_000)
  const origin = new URL(baseURL ?? "")
  if (!["127.0.0.1", "localhost", "[::1]"].includes(origin.hostname) || !origin.port || origin.href !== origin.origin + "/") {
    throw new Error("Use an explicit port on a disposable loopback origin")
  }
  const base = process.env.NEXT_PUBLIC_BASE_PATH ?? ""
  if (base && !/^\/[a-zA-Z0-9_-]+(?:\/[a-zA-Z0-9_-]+)*$/.test(base)) throw new Error("Invalid application prefix")
  const url = base + "/api/conversations"
  const login = { email: randomUUID() + "@example.test", password: "Aa!9-" + randomUUID() }
  const desktop = await browser.newPage({ baseURL, viewport: { width: 1366, height: 820 } })
  let mobile: Awaited<ReturnType<typeof webkit.launch>> | undefined
  let tabletBrowser: Awaited<ReturnType<typeof firefox.launch>> | undefined
  try {
    mobile = await webkit.launch({ executablePath: webkit.executablePath(), args: [] })
    tabletBrowser = await firefox.launch({ executablePath: firefox.executablePath(), args: [] })
    const phone = await mobile.newPage({ baseURL, viewport: { width: 390, height: 844 }, isMobile: true, hasTouch: true })
    const tablet = await tabletBrowser.newPage({ baseURL, viewport: { width: 820, height: 1180 }, hasTouch: true })
    const clients = [desktop, phone, tablet]
    let pageErrors = 0
    expect((await desktop.request.post(base + "/api/auth/register", { data: login })).ok()).toBe(true)
    for (const page of clients) {
      page.on("pageerror", () => { pageErrors++ })
      await page.route("**/*", route => new URL(route.request().url()).origin === origin.origin ? route.continue() : route.abort())
      expect((await page.request.post(base + "/api/auth/login", { data: login })).ok()).toBe(true)
      await page.addInitScript(() => localStorage.setItem("sk:onboarding:v1", "done"))
    }

    const conversation = await (await desktop.request.post(url)).json()
    const docs = url + "/" + conversation.id + "/documents"
    const first = await (await desktop.request.post(docs, { data: {
      title: "交接记录", content: "第一版", clientDraftId: randomUUID(),
    } })).json()
    const editor = async (page: Page, id: string, text: string) => {
      await page.goto(base + "/?c=" + conversation.id)
      await page.getByRole("button", { name: /会话文稿|Documents/ }).first().click()
      await page.getByRole("dialog").getByRole("button", { name: new RegExp(id.slice(-6)) }).click()
      const canvas = page.getByTestId("scholar-canvas-scroll")
      await expect(canvas).toHaveCount(1)
      const content = canvas.locator("[contenteditable=true]")
      await expect(content).toContainText(text)
      return content
    }
    const [deskDraft, phoneDraft] = await Promise.all([desktop, phone].map(page => editor(page, first.id, "第一版")))
    const patch = (p: Page) => p.waitForResponse(r => r.request().method() === "PATCH" && r.url().endsWith(docs + "/" + first.id))
    const retry = phone.getByRole("button", { name: /^(重试|Retry)$/ })
    await phone.context().setOffline(true)
    await phoneDraft.fill("手机尚未确认的正文")
    await expect(retry).toBeVisible({ timeout: 20_000 })
    await expect(phoneDraft).toContainText("手机尚未确认的正文")
    // Losing connectivity must not make the draft unreachable after closing
    // the canvas. Reopen from this tab without a request for the server list.
    await phone.getByRole("button", { name: /^(关闭画板|Close canvas)$/ }).click()
    await expect(phoneDraft).toHaveCount(0)
    let draftReads = 0
    phone.on("request", request => {
      if (request.method() === "GET" && request.url().includes(docs)) draftReads++
    })
    await phone.getByRole("button", { name: /未确认文稿|Unconfirmed drafts/ }).click()
    await phone.getByRole("dialog").getByRole("button", { name: new RegExp(first.id.slice(-6)) }).click()
    await expect(phoneDraft).toContainText("手机尚未确认的正文")
    await expect(retry).toBeVisible()
    expect(draftReads).toBe(0)
    const saved = patch(desktop)
    await deskDraft.fill("电脑已确认的正文")
    expect((await saved).status()).toBe(200)
    await phone.context().setOffline(false)
    const conflict = patch(phone)
    await retry.click()
    expect((await conflict).status()).toBe(409)
    await expect(phoneDraft).toContainText("手机尚未确认的正文")
    await phone.getByText(/对照服务器稿|Compare server draft/).click()
    await expect(phone.locator("details pre:visible")).toContainText("电脑已确认的正文")
    const created = phone.waitForResponse(r => r.request().method() === "POST" && r.url().endsWith(docs))
    await phone.getByRole("button", { name: /另存副本|Save a copy/ }).click()
    const response = await created
    expect(response.status()).toBe(201)
    const copy = await response.json()
    expect(copy.id).not.toBe(first.id)
    expect(copy).toMatchObject({ version: 1, conversationId: conversation.id, content: expect.stringContaining("手机尚未确认的正文") })
    await expect(phone.getByRole("button", { name: /未确认文稿|Unconfirmed drafts/ })).toHaveCount(0)
    await editor(tablet, first.id, "电脑已确认的正文")
    await editor(tablet, copy.id, "手机尚未确认的正文")
    expect(await (await tablet.request.get(docs + "/" + first.id)).json()).toMatchObject({
      version: 2, content: expect.stringContaining("电脑已确认的正文"),
    })
    expect(pageErrors).toBe(0)
  } finally {
    await Promise.all([desktop.close(), mobile?.close(), tabletBrowser?.close()])
  }
})
