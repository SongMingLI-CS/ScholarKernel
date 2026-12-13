import { prisma, closePrisma } from "../src/lib/prisma"
import { decryptRuntimeSecret, encryptRuntimeSecret } from "../src/lib/crypto-server"
import { audit } from "../src/lib/auth/audit"

async function rotate() {
  let cursor: string | undefined
  let updated = 0
  let skipped = 0
  for (;;) {
    const page = await prisma.userSetting.findMany({
      where: { runtimeKeys: { not: null }, userId: { gt: cursor } }, take: 50,
      orderBy: { userId: "asc" }, select: { userId: true, runtimeKeys: true },
    })
    if (!page.length) break
    for (const { userId, runtimeKeys } of page) {
      cursor = userId
      if (!runtimeKeys) continue
      const rotated = await encryptRuntimeSecret(await decryptRuntimeSecret(runtimeKeys))
      const changed = await prisma.$transaction(async tx => {
        const result = await tx.userSetting.updateMany({
          where: { userId, runtimeKeys }, data: { runtimeKeys: rotated },
        })
        if (result.count) {
          await audit(tx, { orgId: userId, actorId: "system", resourceId: userId, resourceType: "UserSetting", action: "rotate" })
        }
        return result.count
      })
      if (changed) updated++
      else skipped++
    }
  }
  console.info("[key rotation]", { updated, skipped })
  if (skipped) process.exitCode = 1
}

rotate().catch(() => {
  console.error("Key rotation failed. Retain prior keys and retry.")
  process.exitCode = 1
}).finally(closePrisma)
