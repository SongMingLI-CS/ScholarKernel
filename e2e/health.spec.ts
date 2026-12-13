import { test, expect } from "@playwright/test"

test("health endpoint returns ok", async ({ request }) => {
  const prefix = process.env.NEXT_PUBLIC_BASE_PATH ?? ""
  const res = await request.get(prefix + "/api/health")
  expect(res.ok()).toBeTruthy()
  const json = (await res.json()) as { status: string }
  expect(json.status).toBe("ok")
})
