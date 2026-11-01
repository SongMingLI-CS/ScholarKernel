import { readFileSync } from "node:fs"
import { test, expect } from "@playwright/test"

test("blind page exposes only allowlisted evidence and exports pending drafts", async ({ page }) => {
  const file = process.env.R3_REVIEW_HTML
  test.skip(!file, "Set R3_REVIEW_HTML to a prepared offline reviewer page")
  const externalRequests: string[] = []
  await page.route("**/*", route => { externalRequests.push(route.request().url()); return route.abort() })
  await page.setContent(readFileSync(file!, "utf8"))
  await expect(page.getByRole("heading", { name: "文献证据人工盲评", exact: true })).toBeVisible()
  await expect(page.locator("article")).toHaveCount(3)
  const html = await page.content()
  for (const name of ["single-agent", "collaborative-multi-agent", "latency_ms", "estimated_micro_cny", "shared_from", "expected_relation"]) expect(html).not.toContain(name)
  const keys = await page.locator("#data").textContent()
  for (const row of JSON.parse(keys!)) expect(Object.keys(row).sort()).toEqual(["answer", "blind_id", "question", "sources"])
  const downloadPromise = page.waitForEvent("download")
  await page.getByRole("button", { name: "导出人工标注 JSONL" }).click()
  const stream = await (await downloadPromise).createReadStream()
  const buffers = []; for await (const chunk of stream!) buffers.push(chunk)
  const exported = Buffer.concat(buffers).toString("utf8").trim().split("\n").map(line => JSON.parse(line))
  expect(exported).toHaveLength(3)
  for (const row of exported) {
    expect(row.annotation_status).toBe("pending"); expect(row.claims).toEqual([])
    expect(row.annotator_id).toBeNull(); expect(row.coverage_reviewed).toBe(false)
    expect(row.claims_confirmed_by_human).toBe(false)
  }
  expect(externalRequests).toEqual([])
})
