import "dotenv/config"

import { PrismaPg } from "@prisma/adapter-pg"
import { PrismaClient } from "../../generated/prisma/client"

const globalForPrisma = globalThis as unknown as { prisma: PrismaClient | undefined }

function poolOption(name: string, defaultValue: number) {
  const raw = process.env[name] ?? ""
  const value = Number(raw)
  return /^\d+$/.test(raw) && value > 0 && Number.isSafeInteger(value) ? value : defaultValue
}

function createPrismaClient() {
  const connectionString = process.env.DATABASE_URL
  if (!connectionString) {
    throw new Error("DATABASE_URL is required")
  }
  const adapter = new PrismaPg({
    connectionString,
    max: poolOption("DATABASE_POOL_MAX", 5),
    idleTimeoutMillis: poolOption("DATABASE_POOL_IDLE_MS", 30_000),
    connectionTimeoutMillis: poolOption("DATABASE_POOL_TIMEOUT_MS", 5000),
  })
  return new PrismaClient({ adapter })
}

export const prisma = globalForPrisma.prisma ?? createPrismaClient()

globalForPrisma.prisma = prisma

export async function closePrisma() {
  await prisma.$disconnect()
}
