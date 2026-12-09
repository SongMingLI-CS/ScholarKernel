import { isHostedMode } from "@/lib/deployment-mode"
import { jsonError, jsonOk, parseJsonBody } from "@/lib/api-utils"
import {
  EMPTY_RUNTIME_KEYS,
  RUNTIME_KEY_FIELDS,
  sanitizeRuntimeKeys,
  type RuntimeKeys,
  type ThemeMode,
} from "@/store/useAgentStore"
import { DEFAULT_USER_ID, resolveUserIdFromRequest } from "@/lib/auth-user"
import { decryptFromStorage, encryptForStorage } from "@/lib/crypto-server"
import type { SettingsPatchBody, SettingsResponse } from "@/lib/db-types"
import { prisma } from "@/lib/prisma"

function mergeRuntimeKeysStored(existing: RuntimeKeys | null, incoming: Partial<RuntimeKeys> | null | undefined): RuntimeKeys | null {
  if (incoming === null) return null
  const base = existing ?? { ...EMPTY_RUNTIME_KEYS }
  const out = { ...EMPTY_RUNTIME_KEYS }
  for (const field of RUNTIME_KEY_FIELDS) {
    const next = incoming?.[field]
    if (next !== undefined) {
      out[field] = typeof next === "string" ? next.trim() : ""
    } else {
      out[field] = base[field] ?? ""
    }
  }
  return sanitizeRuntimeKeys(out)
}

function decryptRuntimeKeys(stored: string | null | undefined): RuntimeKeys | null {
  if (!stored) return null
  try {
    const plaintext = decryptFromStorage(stored)
    const parsed = JSON.parse(plaintext) as Partial<RuntimeKeys>
    return sanitizeRuntimeKeys({ ...EMPTY_RUNTIME_KEYS, ...parsed })
  } catch {
    return null
  }
}

function encryptRuntimeKeys(keys: RuntimeKeys | null): string | null {
  if (!keys) return null
  return encryptForStorage(JSON.stringify(keys))
}

async function getOrCreateSettings(userId: string) {
  if (userId === DEFAULT_USER_ID) {
    await prisma.user.createMany({ data: [{ id: userId }], skipDuplicates: true })
  }
  return prisma.userSetting.upsert({
    where: { userId },
    create: { userId, theme: "dark" },
    update: {},
  })
}

function toSettingsResponse(row: {
  userId: string
  theme: string
  runtimeKeys: string | null
  updatedAt: Date
}): SettingsResponse {
  const hosted = isHostedMode()
  return {
    ...(hosted ? { hosted: true } : {}),
    userId: row.userId,
    theme: row.theme === "light" ? "light" : "dark",
    runtimeKeys: hosted ? null : decryptRuntimeKeys(row.runtimeKeys),
    updatedAt: row.updatedAt.toISOString(),
  }
}

export async function GET(req: Request) {
  try {
    const userId = await resolveUserIdFromRequest(req)
    if (!userId) return jsonError("Unauthorized", 401)
    const row = await getOrCreateSettings(userId)
    return jsonOk(toSettingsResponse(row))
  } catch {
    console.error("[GET /api/settings] settings read failed")
    return jsonError("Failed to load settings", 500)
  }
}

export async function PATCH(req: Request) {
  try {
    const userId = await resolveUserIdFromRequest(req)
    if (!userId) return jsonError("Unauthorized", 401)
    const body = await parseJsonBody<SettingsPatchBody>(req)
    if (!body || typeof body !== "object" || Array.isArray(body)) return jsonError("Invalid body", 400)
    if (isHostedMode() && body.runtimeKeys !== undefined) return jsonError("Provider keys are managed by the server", 400)
    const current = await getOrCreateSettings(userId)
    const currentKeys = body.runtimeKeys !== undefined ? decryptRuntimeKeys(current.runtimeKeys) : null

    const nextTheme: ThemeMode | undefined =
      body.theme === "light" || body.theme === "dark" ? body.theme : undefined

    let nextKeys = currentKeys
    if (body.runtimeKeys !== undefined) {
      nextKeys = mergeRuntimeKeysStored(currentKeys, body.runtimeKeys)
    }

    const updated = await prisma.userSetting.update({
      where: { userId: current.userId },
      data: {
        ...(nextTheme ? { theme: nextTheme } : {}),
        ...(body.runtimeKeys !== undefined ? { runtimeKeys: encryptRuntimeKeys(nextKeys) } : {}),
      },
    })

    return jsonOk(toSettingsResponse(updated))
  } catch {
    console.error("[PATCH /api/settings] settings write failed")
    return jsonError("Failed to update settings", 500)
  }
}
