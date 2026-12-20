import { randomUUID } from "node:crypto"
import { expect, test } from "@playwright/test"

test("Hosted registration, callback and logout stay under the same base path", async ({ page }) => {
  test.skip(process.env.SCHOLAR_TEST_HOSTED !== "1", "Requires an isolated Hosted instance")
  const base = process.env.NEXT_PUBLIC_BASE_PATH || ""
  const email = randomUUID() + "@example.test"
  await page.addInitScript(() => localStorage.setItem("sk:onboarding:v1", "done"))
  await page.goto(base + "/login?callbackUrl=" + encodeURIComponent(base + "/?from=login"))
  await page.getByRole("button", { name: "注册新账号" }).click()
  await page.getByLabel("邮箱").fill(email.toUpperCase())
  await page.getByLabel("密码", { exact: true }).fill("Scholar-Testing-2981")
  await page.getByRole("button", { name: "创建账号" }).click()
  await expect(page.getByRole("status")).toContainText("请使用邮箱和密码登录")
  await page.getByLabel("邮箱").fill(email)
  await page.getByLabel("密码", { exact: true }).fill("Scholar-Testing-2981")
  await page.getByRole("button", { name: "登录", exact: true }).click()
  await expect(page).toHaveURL(new RegExp(base + "/?\\?from=login$"))
  const session = () => page.request.get(base + "/api/auth/session").then(r => r.json())
  expect(await session()).toMatchObject({ authenticated: true })
  await page.getByRole("button", { name: "退出登录" }).click()
  await expect(page).toHaveURL(new RegExp(base + "/login$"))
  expect(await session()).toMatchObject({ authenticated: false })
})

test("two independent editors sync, copy an older revision without overwriting the original and revoke access", async ({ page, browser }) => {
  test.skip(process.env.SCHOLAR_TEST_COLLAB !== "1", "Requires an isolated collaboration server")
  const base = process.env.NEXT_PUBLIC_BASE_PATH || ""
  const peer = await browser.newPage()
  try {
    const emails = await Promise.all([page, peer].map(async p => {
      const email = randomUUID() + "@example.test"
      const data = { email, password: "Scholar-Testing-2981" }
      for (const path of ["register", "login"]) {
        const result = await p.request.post(base + "/api/auth/" + path, { data })
        expect(result.ok()).toBeTruthy()
      }
      await p.addInitScript(() => localStorage.setItem("sk:onboarding:v1", "done"))
      return email
    }))
    const conversations = base + "/api/conversations"
    const conversation = await (await page.request.post(conversations)).json()
    const doc = await (await page.request.post(conversations + "/" + conversation.id + "/documents", {
      data: { clientDraftId: randomUUID(), title: "共同写作", content: "Initial text" },
    })).json()
    const url = base + "/api/collaboration/" + doc.id
    expect((await peer.request.get(url)).status()).toBe(404)
    const share = (revoke: boolean) => page.request.post(url, { data: { email: emails[1], revoke } })
    expect((await share(false)).status()).toBe(202)
    await Promise.all([page, peer].map(async p => {
      await p.goto(base + "/?canvas=" + doc.id)
      await expect(p.locator(".tiptap")).toContainText("Initial text")
    }))
    await page.locator(".tiptap").press("End")
    await page.keyboard.insertText(" manuscript")
    await expect(peer.locator(".tiptap")).toContainText("manuscript")
    const history = async () => (await (await page.request.get(url + "?view=history")).json()).history
    await expect.poll(async () => (await history()).length).toBeGreaterThanOrEqual(2)
    expect((await history())[0]).not.toHaveProperty("content")
    await page.getByText("刷新版本").click()
    await page.getByRole("button", { name: /^版本 1 ·/ }).click()
    await peer.locator(".tiptap").press("End")
    await peer.keyboard.insertText(" concurrently")
    await expect(page.locator(".tiptap")).toContainText("concurrently")
    await expect.poll(async () => (await history()).length).toBeGreaterThanOrEqual(3)
    const payload = { version: 1, draftId: randomUUID() }
    expect((await peer.request.post(url + "/copy", { data: payload })).status()).toBe(404)
    const copied = page.waitForResponse(r => r.url().endsWith(url + "/copy") && r.request().method() === "POST")
    await page.getByRole("button", { name: "另存版本 1" }).click()
    const response = await copied
    expect(response.ok()).toBe(true)
    const copy = await response.json()
    expect(copy.id).not.toBe(doc.id)
    expect(copy.conversationId).toBe(conversation.id)
    const replay = await page.request.post(url + "/copy", { data: response.request().postDataJSON() })
    expect(await replay.json()).toMatchObject({ id: copy.id })
    const read = async (id: string) => {
      const result = await page.request.get(conversations + "/" + conversation.id + "/documents/" + id, { maxRedirects: 0 })
      expect(result.status(), "owner document lookup").toBe(200)
      expect(result.headers()["content-type"]).toContain("application/json")
      const saved = await result.json()
      expect(saved).toMatchObject({ id, conversationId: conversation.id })
      return saved
    }
    expect((await read(copy.id)).content).toContain("Initial text")
    expect((await read(copy.id)).content).not.toContain("manuscript")
    expect((await read(doc.id)).content).toContain("concurrently")
    await expect(peer.locator(".tiptap")).toContainText("manuscript")
    expect((await peer.request.get(base + "/api/collaboration/" + copy.id)).status()).toBe(404)
    await peer.getByText("刷新版本").click()
    await peer.getByRole("button", { name: /^版本 1 ·/ }).click()
    await expect(peer.getByText("仅所有者可另存", { exact: false })).toBeVisible()
    expect((await share(true)).status()).toBe(202)
    for (const query of ["?view=ticket", "?view=history", "?view=revision&version=1"]) {
      expect((await peer.request.get(url + query)).status()).toBe(404)
    }
    await expect(peer.locator(".tiptap")).not.toBeVisible()
    await expect(peer.getByText(/需要文档编辑权限/)).toBeVisible()
    await expect(peer.getByText("刷新版本")).toBeDisabled()
    await expect(peer.getByRole("button", { name: /^版本 1 ·/ })).toHaveCount(0)
    await expect(peer.getByRole("button", { name: "另存版本 1" })).toHaveCount(0)
    await expect(page.locator(".tiptap")).toContainText("concurrently")
    await page.locator(".tiptap").press("End")
    await page.keyboard.insertText(" owner-after-revoke")
    await expect.poll(async () => (await read(doc.id)).content).toContain("owner-after-revoke")
    await expect(peer.getByText(/owner-after-revoke/)).toHaveCount(0)
  } finally {
    await peer.close()
  }
})

test("imports a PDF through the worker and opens the matching page from a search result", async ({ page }) => {
  test.skip(process.env.SCHOLAR_TEST_LIBRARY !== "1", "Requires isolated storage and a document worker")
  const base = process.env.NEXT_PUBLIC_BASE_PATH || ""
  const data = { email: randomUUID() + "@example.test", password: "Scholar-Testing-2981" }
  for (const path of ["register", "login"]) {
    expect((await page.request.post(base + "/api/auth/" + path, { data })).ok()).toBeTruthy()
  }
  await page.setContent("<p>Cover sheet</p><div style='break-before:page'></div><h1>Methods</h1><p>Quantum retrieval experiment compares two methods.</p>")
  const buffer = await page.pdf()
  await page.setViewportSize({ width: 390, height: 844 })
  await page.addInitScript(() => localStorage.setItem("sk:onboarding:v1", "done"))
  await page.goto(base + "/")
  await page.getByRole("button", { name: "文献库", exact: true }).click()
  await expect(page.getByRole("dialog", { name: "项目文献库" })).toBeInViewport({ ratio: 0.99 })
  page.once("dialog", dialog => dialog.accept("Lab"))
  await page.getByText("新建项目", { exact: true }).click()
  const upload = page.locator('aside input[type="file"]')
  await expect(upload).toBeEnabled()
  await upload.setInputFiles({ name: "Paper.pdf", mimeType: "application/pdf", buffer })
  await expect(page.locator("aside li").filter({ hasText: "Paper.pdf" })).toContainText("可检索", { timeout: 45_000 })
  await page.getByPlaceholder("检索已入库文献").fill("Quantum retrieval")
  await page.getByRole("button", { name: "检索", exact: true }).click()
  const metadata = page.waitForResponse(r => r.url().includes("/preview?") && r.url().includes("metadata=1"))
  await page.getByText("[1] Paper.pdf").click()
  const location = await (await metadata).json()
  expect(location).toMatchObject({ page: 2, pageBasis: "pdfjs" })
  expect(location.bbox).toHaveLength(4)
  await expect(page.getByText(/^第 2 页 · .*Quantum retrieval/)).toBeVisible()
  await expect.poll(() => page.locator("aside canvas").evaluate(element => {
    const canvas = element as HTMLCanvasElement
    if (!canvas.height) return false
    const pixels = canvas.getContext("2d")!.getImageData(0, 0, canvas.width, canvas.height).data
    for (let i = 0; i < pixels.length; i += 4) {
      if (pixels[i] > 240 && pixels[i + 1] > 210 && pixels[i + 2] < 190) return true
    }
    return false
  })).toBe(true)
})
