import { Prisma } from "../../../generated/prisma/client"
import { prisma } from "@/lib/prisma"
import { withPersonalOrganization } from "@/lib/auth/tenant"
import { audit } from "@/lib/auth/audit"
import { decryptRuntimeSecret, encryptRuntimeSecret } from "@/lib/crypto-server"
import { kmsProvider } from "@/lib/kms"

/** Read the worker metadata view only. Never keep a DB transaction open across a KMS call. */
export async function rotateRuntimeKeys(apply: boolean, onlyUser?: string) {
  const provider = process.env.KMS_PROVIDER?.trim() || "local"
  const active = provider === "local" ? (process.env.ENCRYPTION_KEY_VERSION?.trim() || "v1") :
    kmsProvider(provider).keyVersion
  const summary = { updated: 0, verified: 0, pending: 0, conflicts: 0 }
  let cursor = ""
  for (;;) {
    const page = await prisma.$queryRaw<{ userId: string }[]>`
      SELECT "userId" FROM sk_rotation_queue WHERE "userId" > ${cursor}
      ${onlyUser ? Prisma.sql`AND "userId" = ${onlyUser}` : Prisma.empty}
      ORDER BY "userId" LIMIT 50`
    if (!page.length) return summary
    for (const { userId } of page) {
      cursor = userId
      const row = await withPersonalOrganization(userId, tx => tx.userSetting.findUnique({
        where: { userId }, select: { runtimeKeys: true },
      }))
      if (row?.runtimeKeys == null) { summary.conflicts++; continue }
      const { runtimeKeys } = row
      const cleartext = await decryptRuntimeSecret(runtimeKeys)
      if (JSON.parse(runtimeKeys).keyVersion === active) { summary.verified++; continue }
      if (!apply) { summary.pending++; continue }
      const rotated = await encryptRuntimeSecret(cleartext)
      if (JSON.parse(rotated).keyVersion !== active || await decryptRuntimeSecret(rotated) !== cleartext) {
        throw new Error("InvalidRotation")
      }
      const updated = await withPersonalOrganization(userId, async tx => {
        const result = await tx.userSetting.updateMany({ where: { userId, runtimeKeys }, data: { runtimeKeys: rotated } })
        if (result.count) {
          await audit(tx, { orgId: userId, actorId: "system", resourceId: userId, resourceType: "UserSetting", action: "rotate" })
        }
        return result.count
      })
      if (updated) summary.updated++
      else summary.conflicts++
    }
  }
}
