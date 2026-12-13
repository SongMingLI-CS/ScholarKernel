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

test("two independent editors sync, restore a revision and revoke access", async ({ page, browser }) => {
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
      data: { title: "共同写作", content: "Initial text" },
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
    await expect.poll(async () => (await (await page.request.get(url)).json()).history.length).toBeGreaterThanOrEqual(2)
    await page.getByText("刷新版本").click()
    await page.getByRole("button", { name: /^版本 1 ·/ }).click()
    page.once("dialog", dialog => dialog.accept())
    await page.getByText("恢复版本 1").click()
    await expect(peer.locator(".tiptap")).toHaveText("Initial text")
    expect((await share(true)).status()).toBe(202)
    expect((await peer.request.get(url)).status()).toBe(404)
  } finally {
    await peer.close()
  }
})
