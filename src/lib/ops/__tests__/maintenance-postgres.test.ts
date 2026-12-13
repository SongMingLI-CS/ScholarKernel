import { randomUUID } from "node:crypto"
import { afterEach, expect, it, vi } from "vitest"

const del = vi.hoisted(() => vi.fn())
vi.mock("@/lib/storage/object-store", () => ({ objectStore: () => ({ delete: del }) }))
afterEach(() => { vi.unstubAllEnvs() })

const integration = it.runIf(process.env.SCHOLAR_TEST_JOB_DB === "1")
integration("one pass retries only once per item and does not starve later object deletions", async () => {
  const { drainObjectDeletions } = await import("@/lib/auth/privacy")
  const { prisma } = await import("@/lib/prisma")
  const prefix = randomUUID()
  const keys = Array.from({ length: 103 }, (_, i) => prefix + "/" + i.toString().padStart(3, "0"))
  const warn = vi.spyOn(console, "warn").mockImplementation(() => {})
  del.mockImplementation(async (key: string) => {
    if (key === keys[0]) throw new Error("storage outage")
  })
  // Uncommitted intents cannot be picked up by another concurrent retention test.
  await prisma.$transaction(async tx => {
    await tx.pendingObjectDeletion.createMany({ data: keys.map(key => ({ key })) })
    expect(await drainObjectDeletions(keys, tx.pendingObjectDeletion)).toBe(1)
    expect(del).toHaveBeenCalledTimes(103)
    expect(warn).toHaveBeenCalledTimes(1)
    del.mockResolvedValue(undefined)
    expect(await drainObjectDeletions(keys, tx.pendingObjectDeletion)).toBe(0)
    expect(del).toHaveBeenCalledTimes(104)
  }, { timeout: 15_000 })
}, 20_000)

integration("inspects, re-encrypts and verifies a local key without re-writing it on retry", async () => {
  const { prisma } = await import("@/lib/prisma")
  const { encryptForStorage, decryptFromStorage } = await import("@/lib/crypto-server")
  const { rotateRuntimeKeys } = await import("../rotation")
  const actor = randomUUID()
  vi.stubEnv("ENCRYPTION_SECRET", "previous-local-material")
  vi.stubEnv("ENCRYPTION_KEY_VERSION", "old")
  vi.stubEnv("KMS_PROVIDER", "local")
  try {
    const original = encryptForStorage("test payload")
    await prisma.user.create({ data: { id: actor, settings: { create: { runtimeKeys: original } } } })
    vi.stubEnv("ENCRYPTION_SECRET", "replacement-local-material")
    vi.stubEnv("ENCRYPTION_KEY_VERSION", "new")
    vi.stubEnv("ENCRYPTION_PREVIOUS_KEYS", JSON.stringify({ old: "previous-local-material" }))
    const read = async () => (await prisma.userSetting.findUniqueOrThrow({ where: { userId: actor } })).runtimeKeys!
    expect(await rotateRuntimeKeys(false, actor)).toMatchObject({ pending: 1, updated: 0 })
    expect(await read()).toBe(original)
    expect(await rotateRuntimeKeys(true, actor)).toMatchObject({ pending: 0, updated: 1 })
    vi.stubEnv("ENCRYPTION_PREVIOUS_KEYS", "{}")
    const changed = await read()
    expect(decryptFromStorage(changed)).toBe("test payload")
    expect(await rotateRuntimeKeys(true, actor)).toMatchObject({ pending: 0, updated: 0, verified: 1 })
    expect(await read()).toBe(changed)
  } finally {
    await prisma.user.deleteMany({ where: { id: actor } })
  }
}, 15_000)
