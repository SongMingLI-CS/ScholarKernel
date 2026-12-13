import { expect, it, vi } from "vitest"
import { POST as submit } from "../agent/jobs/route"
import { POST as run } from "../agent/run/route"
import { GET as status } from "../agent/jobs/[id]/route"
import { GET as stream } from "../agent/jobs/[id]/stream/route"
import { POST as cancel } from "../agent/jobs/[id]/cancel/route"
import { POST as resume } from "../agent/jobs/[id]/resume/route"
import { GET as readApproval, POST as approve } from "../agent/intervention/route"
import { POST as parse } from "../documents/parse/route"
import { POST as checkout } from "../billing/checkout/route"

const guard = vi.hoisted(() => vi.fn(async () => new Response(null, { status: 429 })))
vi.mock("@/lib/auth-user", () => ({ resolveUserIdFromRequest: async () => "actor" }))
vi.mock("@/lib/rate-limit", () => ({ enforceRateLimit: guard }))
vi.mock("@/lib/deployment-mode", () => ({ isHostedMode: () => true }))
vi.mock("@/lib/prisma", () => ({ prisma: {} }))

it.each([
  ["agent", submit], ["agent", run], ["agent", status], ["agent", stream],
  ["agent", cancel], ["agent", resume], ["agent", readApproval], ["agent", approve],
  ["parse", parse], ["checkout", checkout],
] as const)("checks the %s budget before acting on the request (%#)", async (scope, route) => {
  const req = new Request("https://app.test/api")
  const res = await route(req, { params: Promise.resolve({ id: "job" }) })
  expect(res.status).toBe(429)
  expect(guard).toHaveBeenCalledWith(req, scope, expect.objectContaining({ userId: "actor" }))
})
