import { randomUUID } from "node:crypto"
import { afterEach, expect, it, vi } from "vitest"

const fixture = vi.hoisted(() => ({ userId: "", deleteObject: vi.fn() }))
vi.mock("@/auth", () => ({ auth: async () => ({ user: { id: fixture.userId } }), signOut: vi.fn() }))
vi.mock("@/lib/storage/object-store", () => ({ objectStore: () => ({ delete: fixture.deleteObject }) }))
afterEach(() => vi.unstubAllEnvs())

it.runIf(process.env.SCHOLAR_TEST_JOB_DB === "1")("keeps another user's data and retries failed object cleanup after erasure", async () => {
  vi.stubEnv("AUTH_SINGLE_USER","0")
  const { prisma } = await import("@/lib/prisma")
  const { GET } = await import("../export/route")
  const { DELETE } = await import("../route")
  const { drainObjectDeletions, cleanupRetention } = await import("@/lib/auth/privacy")
  const actor = randomUUID()
  const peer = randomUUID()
  const key = actor + "/file.pdf"
  fixture.userId = actor
  await prisma.user.createMany({data:[{id:actor,passwordHash:"never-export-this"},{id:peer}]})
  try {
    await prisma.userSetting.create({data:{userId:actor,runtimeKeys:"never-export-this"}})
    await prisma.conversation.createMany({data:[
      {userId:actor,title:"own work"},{userId:peer,title:"private work"},
      {userId:actor,title:"expired",updatedAt:new Date(0)},
    ]})
    await prisma.project.create({data:{name:"library",userId:actor,documents:{
      create:{title:"manuscript",userId:actor,objectKey:key,status:"ready"},
    }}})
    await prisma.organization.update({where:{id:actor},data:{retentionDays:10}})
    await cleanupRetention("apply")
    const req = new Request("https://example.test/api/account?userId=" + peer)
    const exported = await GET(req)
    const json = await exported.text()
    expect(json).toContain("own work")
    expect(json).not.toMatch(/private work|never-export-this|expired/)
    expect((await DELETE(req)).status).toBe(400)
    fixture.deleteObject.mockRejectedValueOnce(new Error("S3 offline"))
    const deleted = await DELETE(new Request(req,{method:"DELETE",headers:{"X-Confirm-Erasure":"delete"}}))
    expect(deleted.status).toBe(202)
    expect(await prisma.user.findUnique({where:{id:actor}})).toBeNull()
    expect(await prisma.user.findUnique({where:{id:peer}})).toBeTruthy()
    expect(await prisma.pendingObjectDeletion.findUnique({where:{key}})).toBeTruthy()
    await drainObjectDeletions()
    expect(await prisma.pendingObjectDeletion.findUnique({where:{key}})).toBeNull()
    expect(await prisma.project.count({where:{userId:actor}})).toBe(0)
  } finally {
    await prisma.user.deleteMany({where:{id:{in:[actor,peer]}}})
    await prisma.project.deleteMany({where:{userId:actor}})
    await prisma.pendingObjectDeletion.deleteMany({where:{key}})
  }
})
