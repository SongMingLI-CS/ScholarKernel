import { createHash } from "node:crypto"
import { execFileSync } from "node:child_process"
import { readFileSync, mkdtempSync, rmSync } from "node:fs"
import { tmpdir } from "node:os"
import path from "node:path"
import { pathToFileURL } from "node:url"
import { test, expect, type Page } from "@playwright/test"

type BlindRow = { blind_id: string; question: string; answer: string; sources: Array<{ citation_token: string; source_id: string; text: string }> }
const root = process.cwd()
const original = path.join(root, "docs/research/artifacts/r3/reviewer/packet.jsonl")
const originalBytes = readFileSync(original)
const packet: BlindRow[] = originalBytes.toString("utf8").trim().split("\n").map(line => JSON.parse(line))
const protectedFiles = [original, path.join(root, "docs/research/artifacts/r3/reviewer/review.html"), path.join(root, "docs/research/artifacts/r3/coordinator/annotation-key.json")]
const hashes = protectedFiles.map(file => createHash("sha256").update(readFileSync(file)).digest("hex"))
let output: string

test.beforeAll(() => {
  output = mkdtempSync(path.join(tmpdir(), "r4-review-fixture-"))
  execFileSync("python", ["scripts/research/prepare_r4_review.py", "--output", output], { cwd: root })
})
test.afterAll(() => { if (output) rmSync(output, { recursive: true, force: true }) })
test.beforeEach(async ({ page }) => { await page.goto(pathToFileURL(path.join(output, "review.html")).href) })

async function download(page: Page, name: string): Promise<string> {
  const pending = page.waitForEvent("download")
  await page.getByRole("button", { name, exact: true }).click()
  const stream = await (await pending).createReadStream()
  const chunks: Buffer[] = []
  for await (const chunk of stream!) chunks.push(chunk)
  return Buffer.concat(chunks).toString("utf8")
}
async function importText(page: Page, text: string) {
  await page.getByLabel("导入草稿或人工标注文件").setInputFiles({ name: "fixture.json", mimeType: "application/json", buffer: Buffer.from(text) })
}
async function addClaim(page: Page) {
  const row = page.locator("article").first()
  await row.getByRole("button", { name: "添加原子论断", exact: true }).click()
  await row.getByLabel("论断原文", { exact: true }).fill(packet[0].answer.split(". ")[0] + ".")
  return row
}

test("prepares exactly the same packet without changing protected originals", async ({ page }) => {
  expect(readFileSync(path.join(output, "packet.jsonl"))).toEqual(originalBytes)
  expect(protectedFiles.map(file => createHash("sha256").update(readFileSync(file)).digest("hex"))).toEqual(hashes)
  expect(JSON.parse((await page.locator("#data").textContent())!)).toEqual(packet)
  await expect(page.locator("article")).toHaveCount(3)
  const html = await page.content()
  for (const forbidden of ["single-agent", "collaborative-multi-agent", "latency_ms", "estimated_micro_cny", "shared_from", "expected_relation", "provider_usage"]) expect(html).not.toContain(forbidden)
})

test("exports pending defaults with incomplete reminders and no external requests", async ({ page }) => {
  const requests: string[] = []
  page.on("request", request => { if (/^https?:/.test(request.url())) requests.push(request.url()) })
  await page.reload()
  await expect(page.getByText("人工确认 0/3", { exact: true })).toBeVisible()
  const rows = (await download(page, "导出人工标注 JSONL")).trim().split("\n").map(line => JSON.parse(line))
  for (const row of rows) {
    expect(row.claims).toEqual([])
    expect(row.annotation_status).toBe("pending")
    expect(row.annotator_id).toBeNull()
    expect(row.claims_confirmed_by_human).toBe(false)
    expect(row.coverage_reviewed).toBe(false)
  }
  await expect(page.getByRole("status")).toContainText("未完成")
  expect(requests).toEqual([])
})

test("supports manual split/remove and resets confirmation when claims change", async ({ page }) => {
  const row = await addClaim(page)
  const text = row.getByLabel("论断原文", { exact: true })
  await text.evaluate((element: HTMLTextAreaElement) => element.setSelectionRange(12, 12))
  await row.getByRole("button", { name: "按光标拆分", exact: true }).click()
  await expect(row.locator("fieldset")).toHaveCount(2)
  await expect(row.getByLabel("论断原文", { exact: true }).first()).toHaveValue(packet[0].answer.slice(0, 12).trim())
  await row.getByRole("button", { name: "移除论断", exact: true }).first().click()
  await expect(row.locator("fieldset")).toHaveCount(1)
  await expect(row.getByRole("combobox", { name: "支持性标签" })).toHaveValue("")
  await expect(row.getByLabel("已人工确认全部原子论断及回答覆盖", { exact: true })).not.toBeChecked()
})

test("locates cited evidence beside the unmodified answer", async ({ page }) => {
  const row = page.locator("article").first()
  await row.getByRole("button", { name: "定位引用 [1]", exact: true }).first().click()
  await expect(row.locator(".source.selected")).toContainText(packet[0].sources[0].source_id)
  await expect(row.locator(".source.selected pre")).toHaveText(packet[0].sources[0].text)
  await expect(row.locator(".answer")).toHaveText(packet[0].answer)
})

test("saves and explicitly restores local draft progress after reload", async ({ page }) => {
  await page.getByLabel("标注者代号", { exact: true }).fill("TEST FIXTURE ONLY")
  const row = await addClaim(page)
  await row.getByLabel("事实性论断", { exact: true }).check()
  await row.getByRole("combobox", { name: "支持性标签" }).selectOption("insufficient_evidence")
  await page.getByRole("button", { name: "保存本机草稿", exact: true }).click()
  await page.reload()
  await page.getByRole("button", { name: "恢复本机草稿", exact: true }).click()
  await expect(page.getByLabel("标注者代号", { exact: true })).toHaveValue("TEST FIXTURE ONLY")
  await expect(page.locator("article").first().getByRole("combobox", { name: "支持性标签" })).toHaveValue("insufficient_evidence")
  await expect(page.getByText("人工确认 0/3", { exact: true })).toBeVisible()
})

test("round-trips an explicit draft envelope without inventing completion", async ({ page }) => {
  await addClaim(page)
  const text = await download(page, "导出草稿 JSON")
  const draft = JSON.parse(text)
  expect(draft.format).toBe("scholarkernel-blind-draft")
  expect(draft.provenance).toBe("manual-review-draft")
  expect(draft.packet).toEqual(packet)
  await page.reload()
  await importText(page, text)
  await expect(page.locator("article").first().locator("fieldset")).toHaveCount(1)
  await expect(page.getByText("人工确认 0/3", { exact: true })).toBeVisible()
})

for (const mutation of ["hash", "id", "order", "question", "answer", "evidence"]) {
  test(`rejects draft ${mutation} mismatch atomically`, async ({ page }) => {
    const draft = JSON.parse(await download(page, "导出草稿 JSON"))
    if (mutation === "hash") draft.packet_sha256 = "0".repeat(64)
    if (mutation === "id") draft.packet[0].blind_id = "changed"
    if (mutation === "order") draft.packet.reverse()
    if (mutation === "question") draft.packet[0].question += "changed"
    if (mutation === "answer") draft.packet[0].answer += "changed"
    if (mutation === "evidence") draft.packet[0].sources[0].text += "changed"
    await page.getByLabel("标注者代号", { exact: true }).fill("KEEP CURRENT")
    await importText(page, JSON.stringify(draft))
    await expect(page.getByRole("status")).toContainText("拒绝导入")
    await expect(page.getByLabel("标注者代号", { exact: true })).toHaveValue("KEEP CURRENT")
  })
}

test("restores only verified manual confirmation and exports scorer-compatible rows", async ({ page }) => {
  const row = await addClaim(page)
  await page.getByLabel("标注者代号", { exact: true }).fill("TEST FIXTURE ONLY")
  await row.getByLabel("事实性论断", { exact: true }).check()
  await row.getByRole("combobox", { name: "支持性标签" }).selectOption("insufficient_evidence")
  await row.getByLabel("已人工确认全部原子论断及回答覆盖", { exact: true }).check()
  await expect(page.getByText("人工确认 1/3", { exact: true })).toBeVisible()
  const text = await download(page, "导出人工标注 JSONL")
  const rows = text.trim().split("\n").map(line => JSON.parse(line))
  expect(rows[0]).toMatchObject({ annotation_status: "complete", claims_confirmed_by_human: true, coverage_reviewed: true, annotator_id: "TEST FIXTURE ONLY" })
  expect(rows[0].claims[0]).toMatchObject({ claim_id: "c1", factual: true, support_label: "insufficient_evidence", citations: [] })
  expect(rows[1].annotation_status).toBe("pending")
  await page.reload()
  await importText(page, text)
  await expect(page.getByText("人工确认 1/3", { exact: true })).toBeVisible()
  await row.getByLabel("论断原文", { exact: true }).fill("changed")
  await expect(page.getByText("人工确认 0/3", { exact: true })).toBeVisible()
})

test("rejects final annotation evidence edits and dishonest complete flags", async ({ page }) => {
  const text = await download(page, "导出人工标注 JSONL")
  const rows = text.trim().split("\n").map(line => JSON.parse(line))
  rows[0].annotation_status = "complete"
  await importText(page, rows.map(row => JSON.stringify(row)).join("\n"))
  await expect(page.getByRole("status")).toContainText("拒绝导入")
  rows[0].annotation_status = "pending"
  rows[0].sources[0].text += "changed"
  await importText(page, rows.map(row => JSON.stringify(row)).join("\n"))
  await expect(page.getByRole("status")).toContainText("拒绝导入")
  await expect(page.getByText("人工确认 0/3", { exact: true })).toBeVisible()
})
