import { randomUUID } from "node:crypto"
import bcrypt from "bcryptjs"
import { creditBalance } from "@/lib/billing/ledger"
import { isHostedMode } from "@/lib/deployment-mode"
import { prisma } from "@/lib/prisma"
import { readAuthenticatedUserId, verifyPassword } from "@/lib/session-auth"
import type { Prisma } from "../../../generated/prisma/client"
import { authMode } from "./config"
import { normalizedEmail } from "./validation"

const publicUser = { id: true, name: true, email: true, image: true } as const
const dummyHash = "$2b$12$KIdVVeojVMUOkA6AvH02aOhkae.DlrvwCDIhcpQpfB8sY4Q7v75te"

async function recordSignup(tx: Prisma.TransactionClient, userId: string) {
  await tx.$queryRaw`SELECT set_config('app.current_org_id', ${userId}, true)`
  await tx.auditLog.create({ data: {
    orgId: userId, actorId: userId, action: "signup", resourceType: "User", resourceId: userId,
  } })
  const amount = process.env.HOSTED_SIGNUP_GRANT_MICRO_USD?.trim()
  if (!isHostedMode() || !amount || !/^[1-9]\d{0,18}$/.test(amount) || BigInt(amount) > 9223372036854775807n) return
  await creditBalance({
    userId, amountMicroUsd: BigInt(amount), type: "grant", idempotencyKey: "signup:grant:" + userId,
  }, tx)
}

export async function registerPasswordUser(email: string, password: string) {
  // Pay the same bcrypt cost for duplicates and hash before acquiring a DB connection.
  const passwordHash = await bcrypt.hash(password, 12)
  const id = randomUUID()
  await prisma.$transaction(async tx => {
    // Historical administrator addresses may have mixed case. Keep their identity intact.
    const existing = await tx.$queryRaw`SELECT 1 FROM "User" WHERE lower(trim(email)) = ${email} LIMIT 1` as unknown[]
    if (existing.length) return
    const created = await tx.user.createMany({
      data: [{ id, email, passwordHash, passwordLoginEnabled: true }], skipDuplicates: true,
    })
    if (created.count) await recordSignup(tx, id)
  })
}

export async function createOAuthUser(profile: { name?: string | null; email: string; image?: string | null; emailVerified: Date | null }) {
  return prisma.$transaction(async tx => {
    const user = await tx.user.create({
      data: {
        name: profile.name, email: profile.email?.trim().toLowerCase() || null,
        image: profile.image, emailVerified: profile.emailVerified,
      },
      select: { ...publicUser, emailVerified: true },
    })
    await recordSignup(tx, user.id)
    return { ...user, email: user.email ?? "" }
  })
}

export async function authorizeCredentials(credentials: Partial<Record<"email" | "password", unknown>>) {
  const mode = authMode()
  const password = typeof credentials.password === "string" ? credentials.password : ""
  if (mode === "open" || !password.trim()) return null
  if (mode === "single") {
    if (!verifyPassword(password)) return null
    const id = readAuthenticatedUserId()
    return prisma.user.upsert({
      where: { id }, update: {}, select: publicUser,
      create: { id, name: "Admin", email: process.env.AUTH_USER_EMAIL?.trim() || null },
    })
  }
  const email = normalizedEmail(credentials.email)
  if (!email || Buffer.byteLength(password) > 72) return null
  const account = await prisma.user.findUnique({
    where: { email }, select: { ...publicUser, passwordLoginEnabled: true, passwordHash: true },
  })
  const hash = account?.passwordLoginEnabled ? account.passwordHash : null
  const valid = await bcrypt.compare(password, hash || dummyHash)
  if (!account || !hash || !valid) return null
  const { id, name, image } = account
  return { id, name, email, image }
}
