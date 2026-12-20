import { execFile } from "node:child_process"
import { randomUUID } from "node:crypto"
import { promisify } from "node:util"
import { PrismaPg } from "@prisma/adapter-pg"
import { afterAll, beforeAll, describe, expect, it, vi } from "vitest"
import { PrismaClient } from "../../../../../generated/prisma/client"

const session = vi.hoisted(() => ({ id: "", signOut: vi.fn(), remove: vi.fn() }))
vi.mock("@/auth", () => ({ auth: async () => ({ user: { id: session.id } }), signOut: session.signOut }))
vi.mock("@/lib/storage/object-store", () => ({ objectStore: () => ({ delete: session.remove }) }))

// Two real, restricted logins only. The object store and Auth.js identity are local doubles.
describe.runIf(process.env.SCHOLAR_TEST_RLS === "1")("account and retention lifecycle", () => {
  let web: PrismaClient
  let worker: PrismaClient
  const [owner, peer, retiring] = [randomUUID(), randomUUID(), randomUUID()]
  const users = [owner, peer, retiring]
  const old = new Date("2000-01-01T00:00:00Z")
  const objectKey = randomUUID()
  const keys = Array.from({ length: 105 }, () => randomUUID())

  beforeAll(async () => {
    for (const url of [process.env.DATABASE_URL, process.env.WORKER_DATABASE_URL]) {
      if (!url || !["127.0.0.1", "localhost", "[::1]"].includes(new URL(url).hostname)) {
        throw new Error("Use an isolated loopback database")
      }
    }
    vi.stubEnv("AUTH_SINGLE_USER", "0")
    web = (await import("@/lib/prisma")).prisma
    worker = new PrismaClient({ adapter: new PrismaPg({ connectionString: process.env.WORKER_DATABASE_URL, max: 2 }) })
    const { verifyDatabaseRole } = await import("@/lib/ops/runtime-role")
    await verifyDatabaseRole("web", web)
    await verifyDatabaseRole("worker", worker)
    await web.user.createMany({ data: users.map(id => ({ id })) })
  })
  afterAll(async () => {
    if (web) {
      const { withPersonalOrganization: scope } = await import("@/lib/auth/tenant")
      for (const userId of users) await scope(userId, tx => tx.project.deleteMany({ where: { userId } }))
      await web.user.deleteMany({ where: { id: { in: users } } })
      await web.pendingObjectDeletion.deleteMany({ where: { key: { in: [...keys, objectKey] } } })
      await web.$disconnect()
    }
    await worker?.$disconnect()
    vi.unstubAllEnvs()
  })

  it("previews without mutations, expires in pages, protects active work and retries storage independently", async () => {
    const { withPersonalOrganization: scope } = await import("@/lib/auth/tenant")
    const { cleanupRetention } = await import("@/lib/auth/privacy")
    await scope(peer, tx => tx.conversation.create({ data: { userId: peer, updatedAt: old } }))
    await scope(owner, async tx => {
      await tx.organization.update({ where: { id: owner }, data: { retentionDays: 10 } })
      const project = await tx.project.create({ data: { userId: owner, name: "Expired" } })
      const active = await tx.project.create({ data: { userId: owner, name: "In use" } })
      const base = { projectId: project.id, userId: owner, title: "Draft", updatedAt: old }
      await tx.libraryDocument.createMany({ data: [
        ...Array.from({ length: 105 }, (_, i) => ({ ...base, status: "ready", objectKey: i ? null : objectKey })),
        { ...base, status: "queued" }, { ...base, status: "processing" },
        { ...base, status: "ready", projectId: active.id }, { ...base, status: "ready", updatedAt: new Date() },
      ] })
      const conversation = { userId: owner, updatedAt: old }
      const target = await tx.conversation.create({ data: { ...conversation, title: "Agent target" } })
      await tx.conversation.create({ data: { ...conversation, title: "Old", documents: { create: { updatedAt: old } } } })
      await tx.conversation.create({ data: { ...conversation, title: "Edited", documents: { create: { content: "Recent" } } } })
      await tx.conversation.create({ data: {
        ...conversation, title: "Replied", messages: { create: { role: "user", content: "Recent" } },
      } })
      await tx.agentJob.createMany({ data: [
        { userId: owner, input: "terminal", status: "done", updatedAt: old },
        { userId: owner, input: "active", status: "waiting_approval", updatedAt: old,
          runConfig: { conversationId: target.id, projectId: active.id } },
      ] })
    })
    const counts = { manuscripts: 105, objects: 1, jobs: 1, conversations: 1, failedTenants: 0 }
    const now = Date.now()
    expect(await cleanupRetention("dry-run", now, worker)).toMatchObject({ ...counts, mode: "dry-run" })
    expect(session.remove).not.toHaveBeenCalled()
    expect(await scope(owner, tx => tx.libraryDocument.count())).toBe(109)
    expect(await scope(owner, tx => tx.auditLog.count({ where: { action: "retention" } }))).toBe(0)
    await expect(cleanupRetention("apply", now + 86_400_000, worker)).rejects.toThrow("InvalidRetentionTime")
    session.remove.mockRejectedValueOnce(new Error("storage offline"))
    expect(await cleanupRetention("apply", now, worker)).toMatchObject({ ...counts, pendingObjectDeletions: 1 })
    expect(await scope(owner, tx => tx.libraryDocument.count())).toBe(4)
    expect(await scope(owner, tx => tx.conversation.count())).toBe(3)
    expect(await scope(peer, tx => tx.conversation.count())).toBe(1)
    expect(await scope(owner, tx => tx.agentJob.count())).toBe(1)
    expect(await scope(owner, tx => tx.auditLog.count({ where: { action: "retention" } }))).toBe(2)
    expect(await web.pendingObjectDeletion.findUnique({ where: { key: objectKey } })).toBeTruthy()
    expect(await cleanupRetention("dry-run", now, worker)).toMatchObject({ manuscripts: 0, pendingObjectDeletions: 1 })
    expect(session.remove).toHaveBeenCalledTimes(1)
    expect(await cleanupRetention("apply", now, worker)).toMatchObject({ manuscripts: 0, pendingObjectDeletions: 0 })
    expect(session.remove).toHaveBeenCalledTimes(2)
    expect(await scope(owner, tx => tx.auditLog.count({ where: { action: "retention" } }))).toBe(2)
    await scope(owner, tx => tx.organization.update({ where: { id: owner }, data: { retentionDays: null } }))
  }, 15000)

  it("does not apply a stale policy while an administrator is disabling expiry", async () => {
    const { withOrganization } = await import("@/lib/auth/rbac")
    const { cleanupRetention } = await import("@/lib/auth/privacy")
    const id = await withOrganization(owner, owner, "manage", async tx => {
      await tx.organization.update({ where: { id: owner }, data: { retentionDays: 1 } })
      return (await tx.conversation.create({ data: { userId: owner, updatedAt: old } })).id
    })
    // Real concurrent sessions: worker discovery sees the prior committed
    // setting while the administrative update still holds the policy row.
    await withOrganization(owner, owner, "manage", async tx => {
      await tx.organization.update({ where: { id: owner }, data: { retentionDays: null } })
      const result = await cleanupRetention("apply", Date.now(), worker)
      expect(result.failedTenants).toBe(1)
    }, { timeout: 15_000 })
    const retry = await cleanupRetention("apply", Date.now(), worker)
    expect(retry.failedTenants).toBe(0)
    expect(await withOrganization(owner, owner, "read", tx => tx.conversation.findUnique({ where: { id } }))).toBeTruthy()
  }, 20000)

  it("runs the real CLI read-only by default, rejects ambiguous arguments, and requires explicit apply", async () => {
    const { withPersonalOrganization: scope } = await import("@/lib/auth/tenant")
    await scope(peer, async tx => {
      await tx.organization.update({ where: { id: peer }, data: { retentionDays: 10 } })
      await tx.conversation.create({ data: { userId: peer, title: "Expired CLI fixture", updatedAt: old } })
    })
    const commandAs = (database: string | undefined, ...args: string[]) => promisify(execFile)(process.execPath, [
      "--import", "tsx", "scripts/cleanup-retention.ts", ...args,
    ], { env: { NODE_ENV: "production", DOTENV_CONFIG_PATH: "/dev/null", DATABASE_URL: database } })
    const command = (...args: string[]) => commandAs(process.env.WORKER_DATABASE_URL, ...args)
    const read = () => scope(peer, tx => tx.conversation.count({ where: { title: "Expired CLI fixture" } }))
    const preview = await command()
    expect(preview.stdout).toContain('"mode":"dry-run"')
    expect(preview.stdout).not.toContain(peer)
    await expect(command("--apply", "--dry-run")).rejects.toMatchObject({ code: 2 })
    await expect(commandAs(process.env.DATABASE_URL, "--apply")).rejects.toMatchObject({ code: 1 })
    expect(await read()).toBe(1)
    expect((await command("--apply")).stdout).toContain('"mode":"apply"')
    expect(await read()).toBe(0)
  }, 20000)

  it("exports user content without processing internals and makes large erasures durable before sign-out", async () => {
    const { withPersonalOrganization: scope } = await import("@/lib/auth/tenant")
    const { GET } = await import("../export/route")
    const { DELETE } = await import("../route")
    session.id = retiring
    const req = new Request("https://app.test/api/account", { method: "DELETE", headers: { "X-Confirm-Erasure": "delete" } })
    const job = await scope(retiring, async tx => {
      const project = await tx.project.create({ data: { userId: retiring, name: "My corpus" } })
      await tx.libraryDocument.createMany({ data: keys.map(key => ({
        userId: retiring, projectId: project.id, title: "Personal study", objectKey: key, status: "ready",
        ingestError: "private worker diagnostic", content: "Account content",
      })) })
      return tx.agentJob.create({ data: { userId: retiring, input: "pending" } })
    })
    const res = await GET(new Request("https://app.test/api/account/export"))
    expect(res.status).toBe(200)
    expect(res.headers.get("cache-control")).toContain("no-store")
    const json = await res.text()
    expect(json).toContain("Account content")
    expect(json).not.toMatch(/private worker diagnostic|objectKey|ingestGeneration|ingestLeaseUntil/)
    const conflict = await DELETE(req)
    expect(conflict.status).toBe(409)
    expect(await conflict.json()).toMatchObject({ code: "AccountInUse" })
    expect(await scope(retiring, tx => tx.libraryDocument.count())).toBe(105)
    await scope(retiring, tx => tx.agentJob.update({ where: { id: job.id }, data: { status: "done" } }))
    const reviewAt = new Date(Date.now() + 45_000)
    await scope(retiring, tx => tx.paymentIntent.createMany({ data: [
      { status: "open", reviewAt: new Date(Date.now() + 15_000) },
      { status: "initiated", reviewAt },
    ].map(row => ({ ...row, userId: retiring, requestKey: randomUUID(), amountMicroUsd: 100n })) }))
    const review = await DELETE(req)
    expect(review.status).toBe(409)
    expect(await review.json()).toMatchObject({ code: "PaymentReviewPending", retryAt: reviewAt.toISOString() })
    expect(await scope(retiring, tx => tx.paymentIntent.count({ where: { status: "review" } }))).toBe(2)
    expect(await scope(retiring, tx => tx.libraryDocument.count())).toBe(105)
    expect(session.signOut).not.toHaveBeenCalled()
    // reviewAt is immutable for sk_web. Advance the application clock, leaving all database grants intact.
    vi.useFakeTimers({ toFake: ["Date"] })
    vi.setSystemTime(reviewAt)
    session.signOut.mockRejectedValueOnce(new Error("cookie store unavailable"))
    const deleted = await DELETE(req).finally(() => vi.useRealTimers())
    expect(deleted.status).toBe(202)
    expect(await deleted.json()).toEqual({ cleanupPending: true, signOutPending: true })
    expect(await web.user.findUnique({ where: { id: retiring } })).toBeNull()
    expect(await web.pendingObjectDeletion.count({ where: { key: { in: keys } } })).toBe(105)
    expect(session.remove).not.toHaveBeenCalled()
    expect(await scope(retiring, tx => tx.paymentIntent.count({ where: { status: "quarantined" } }))).toBe(2)
  }, 15000)
})
