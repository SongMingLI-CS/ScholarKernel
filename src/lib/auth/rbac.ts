import { type OrganizationRole, Prisma } from "../../../generated/prisma/client"
import { prisma } from "@/lib/prisma"

export type Permission = "read" | "write" | "manage" | "billing"
const permissions: Record<OrganizationRole, Permission[]> = {
  owner: ["read", "write", "manage", "billing"],
  admin: ["read", "write", "manage"],
  researcher: ["read", "write"],
  viewer: ["read"],
}

export function can(role: OrganizationRole, permission: Permission) {
  return permissions[role].includes(permission)
}

export async function withOrganization<T>(
  userId: string, organizationId: string, permission: Permission,
  operation: (tx: Prisma.TransactionClient, role: OrganizationRole) => Promise<T>,
): Promise<T> {
  return prisma.$transaction(async tx => {
    // Serialize management operations before any ownership transfer upgrades the row lock.
    const lock = permission === "manage" ? Prisma.sql`FOR UPDATE` : Prisma.sql`FOR SHARE`
    const [membership] = await tx.$queryRaw<{ role: OrganizationRole }[]>`
      SELECT role FROM "OrganizationMember"
      WHERE "organizationId" = ${organizationId} AND "userId" = ${userId} ${lock}
    `
    if (!membership || !can(membership.role, permission)) throw new Error("Forbidden")
    // Equivalent to SET LOCAL, with a bound value. Never leak context to a pooled connection.
    await tx.$queryRaw`SELECT set_config('app.current_org_id', ${organizationId}, true)`
    return operation(tx, membership.role)
  })
}

export async function assertProviderAllowed(organizationId: string, providerId: string) {
  const org = await prisma.organization.findUnique({
    where: { id: organizationId }, select: { allowedProviders: true },
  })
  if (!org || (org.allowedProviders.length && !org.allowedProviders.includes(providerId))) {
    throw new Error("ProviderNotAllowed")
  }
  return org.allowedProviders
}
