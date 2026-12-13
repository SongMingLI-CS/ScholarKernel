import { randomUUID } from "node:crypto"
import { afterEach, describe, expect, it, vi } from "vitest"
import bcrypt from "bcryptjs"

afterEach(() => {
  vi.restoreAllMocks()
  vi.unstubAllEnvs()
})

describe.runIf(process.env.SCHOLAR_TEST_JOB_DB === "1")("identity and organization isolation on PostgreSQL", () => {
  it("registers one user, workspace, grant and audit record under concurrent signup", async () => {
    vi.stubEnv("SCHOLAR_HOSTED_MODE","1")
    vi.stubEnv("AUTH_SINGLE_USER","0")
    vi.stubEnv("HOSTED_SIGNUP_GRANT_MICRO_USD","120000")
    const { prisma } = await import("@/lib/prisma")
    const { registerPasswordUser, authorizeCredentials } = await import("../credentials")
    const email = randomUUID() + "@example.org"
    const password = "strong passphrase 14"
    try {
      await Promise.all([registerPasswordUser(email,password), registerPasswordUser(email,password)])
      const account = await prisma.user.findUniqueOrThrow({where:{email}})
      expect(await bcrypt.compare(password,account.passwordHash!)).toBe(true)
      expect(await authorizeCredentials({email: email.toUpperCase(),password})).toMatchObject({id:account.id})
      expect(await authorizeCredentials({email,password:"wrong"})).toBeNull()
      expect(await prisma.organizationMember.findFirst({where:{userId:account.id}})).toMatchObject({organizationId:account.id, role:"owner"})
      expect(await prisma.workspace.count({where:{organizationId:account.id}})).toBe(1)
      expect(await prisma.userBilling.findUnique({where:{userId:account.id}})).toMatchObject({balanceMicroUsd:120000n,organizationId:account.id})
      expect(await prisma.billingLedger.findMany({where:{userId:account.id}})).toMatchObject([{type:"grant",idempotencyKey:"signup:grant:"+account.id}])
      const row = await prisma.auditLog.findFirstOrThrow({where:{actorId:account.id}})
      await expect(prisma.auditLog.delete({where:{id:row.id}})).rejects.toThrow()
    } finally {
      await prisma.user.deleteMany({where:{email}})
    }
  },15000)

  it("rolls back signup when a grant cannot be applied", async () => {
    vi.stubEnv("SCHOLAR_HOSTED_MODE","1")
    vi.stubEnv("HOSTED_SIGNUP_GRANT_MICRO_USD","1")
    const { prisma } = await import("@/lib/prisma")
    const { registerPasswordUser } = await import("../credentials")
    const ledger = await import("@/lib/billing/ledger")
    vi.spyOn(ledger,"creditBalance").mockRejectedValueOnce(new Error("Ledger unavailable"))
    const email = randomUUID() + "@example.org"
    await expect(registerPasswordUser(email,"a strong password 123")).rejects.toThrow("Ledger unavailable")
    expect(await prisma.user.findUnique({where:{email}})).toBeNull()
  })

  it("retains the configured admin id and blocks a historic password hash after switching modes", async () => {
    const id = randomUUID()
    const email = id + "@example.org"
    const password = "old shared password 123"
    vi.stubEnv("AUTH_PASSWORD",password)
    vi.stubEnv("AUTH_USER_EMAIL",email)
    vi.stubEnv("AUTH_USER_ID",id)
    const { prisma } = await import("@/lib/prisma")
    const { authorizeCredentials } = await import("../credentials")
    try {
      await prisma.user.create({data:{id,email,passwordHash:await bcrypt.hash(password,4)}})
      expect(await authorizeCredentials({password})).toMatchObject({id})
      vi.stubEnv("AUTH_SINGLE_USER","0")
      expect(await authorizeCredentials({email,password})).toBeNull()
    } finally {
      await prisma.user.deleteMany({where:{id}})
    }
  })

  it("scopes transactions to a verified membership and enforces role permissions", async () => {
    const { prisma } = await import("@/lib/prisma")
    const { withOrganization } = await import("../rbac")
    const owner = randomUUID()
    const other = randomUUID()
    await prisma.user.createMany({data:[{id:owner},{id:other}]})
    try {
      await expect(withOrganization(other, owner, "read", async () => 1)).rejects.toThrow("Forbidden")
      await prisma.organizationMember.create({data:{userId:other,organizationId:owner,role:"viewer"}})
      await expect(withOrganization(other, owner, "write", async () => 1)).rejects.toThrow("Forbidden")
      const result = await withOrganization(other,owner,"read",async tx =>
        tx.$queryRaw<{org:string}[]>`SELECT current_setting('app.current_org_id') AS org`)
      expect(result[0].org).toBe(owner)
    } finally {
      await prisma.user.deleteMany({where:{id:{in:[owner,other]}}})
    }
  })
})
