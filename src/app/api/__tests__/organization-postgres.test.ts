import { randomUUID } from "node:crypto"
import { expect, it, vi } from "vitest"

const actor = vi.hoisted(() => ({ id: "" }))
vi.mock("@/auth", () => ({ auth: async () => ({ user: { id: actor.id } }) }))

it.runIf(process.env.SCHOLAR_TEST_JOB_DB === "1")("manages team roles without sharing personal data or escalating privileges", async () => {
  const { POST, PATCH, GET } = await import("../organizations/route")
  const { prisma } = await import("@/lib/prisma")
  const { assertProviderAllowed } = await import("@/lib/auth/rbac")
  const [owner, member] = [randomUUID(), randomUUID()]
  const req = (body?: object) => new Request("https://app.test/api/organizations", {
    method: body ? "POST" : "GET", body: body ? JSON.stringify(body) : undefined,
  })
  vi.stubEnv("AUTH_SINGLE_USER", "0")
  await prisma.user.createMany({ data: [{ id: owner }, { id: member }] })
  let team: string | undefined
  try {
    actor.id = owner
    const result = await POST(req({ name: "Research group" }))
    expect(result.status).toBe(201)
    const { id } = await result.json()
    team = id
    expect(await prisma.workspace.count({ where: { organizationId: id } })).toBe(1)
    const role = (organizationId: string, userId: string, role: string) =>
      PATCH(req({ organizationId, userId, role }))
    expect((await role(owner, member, "viewer")).status).toBe(403)
    expect((await role(id, member, "viewer")).status).toBe(200)
    const policy = () => PATCH(req({ organizationId: id, retentionDays: 30, allowedProviders: ["openai"] }))
    expect((await policy()).status).toBe(200)
    await expect(assertProviderAllowed(id, "google")).rejects.toThrow("ProviderNotAllowed")
    actor.id = member
    const list = (await (await GET(req())).json()).organizations
    expect(list.map((row: { organizationId: string }) => row.organizationId).sort()).toEqual([member, id].sort())
    expect((await role(id, member, "admin")).status).toBe(403)
    expect((await policy()).status).toBe(403)
    actor.id = owner
    expect((await role(id, member, "owner")).status).toBe(200)
    expect((await policy()).status).toBe(403)
    actor.id = member
    expect((await role(id, owner, "remove")).status).toBe(200)
    expect(await prisma.organizationMember.count({ where: { organizationId: id } })).toBe(1)
    expect(await prisma.auditLog.count({ where: { orgId: id } })).toBe(5)
  } finally {
    if (team) await prisma.organization.delete({ where: { id: team } })
    await prisma.user.deleteMany({ where: { id: { in: [member, owner] } } })
    vi.unstubAllEnvs()
  }
})
