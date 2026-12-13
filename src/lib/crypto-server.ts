import { createCipheriv, createDecipheriv, randomBytes, scryptSync } from "node:crypto"

const ALGO = "aes-256-gcm" as const
const IV_LEN = 12
const KEY_LEN = 32
const KEY_SALT = "scholarkernel-runtime-keys"

/**
 * 派生密钥缓存，键为 secret 字符串本身。
 *
 * scrypt 是**故意**慢的 KDF，但它的输入在整个进程生命周期里是常量
 * （`ENCRYPTION_SECRET` 不会在运行时变）。不缓存的话每一轮
 * 「解密 → 修改 → 加密」都要付两遍 KDF，而 `scryptSync` 还是同步的 ——
 * 实测单次 ≈ 39.4 ms 且额外分配约 16 MiB，`GET /api/settings` 等于
 * 白等 39 ms，`PATCH` 约 79 ms，同时把事件循环按住不放。
 *
 * 键用 secret 本身而不是「是否已缓存」的布尔量：测试与密钥轮换会改环境变量，
 * 换了 secret 就必须重新派生，否则会用旧密钥去解新密文。
 */
const KEY_CACHE_MAX_ENTRIES = 8
const derivedKeyCache = new Map<string, Buffer>()

/** Dev-only fallback; never used when NODE_ENV=production. */
export const DEV_FALLBACK_ENCRYPTION_SECRET = "scholarkernel-dev-secret"

type EncryptedBlob = {
  iv: string
  tag: string
  data: string
}

function isProductionEnv() {
  return process.env.NODE_ENV === "production"
}

function readSecretFromEnv(): string | undefined {
  const raw = process.env.ENCRYPTION_SECRET ?? process.env.DATABASE_ENCRYPTION_KEY
  const trimmed = typeof raw === "string" ? raw.trim() : ""
  return trimmed.length > 0 ? trimmed : undefined
}

/** Resolve runtime encryption secret; throws in production if unset. */
export function resolveEncryptionSecret(): string {
  const fromEnv = readSecretFromEnv()
  if (fromEnv) return fromEnv
  if (isProductionEnv()) {
    throw new Error(
      "Missing ENCRYPTION_SECRET (or DATABASE_ENCRYPTION_KEY): required in production to encrypt runtime API keys at rest."
    )
  }
  return DEV_FALLBACK_ENCRYPTION_SECRET
}

/** Call during server startup to fail fast in production without a secret. */
export function assertEncryptionSecretForProduction(): void {
  if (!isProductionEnv()) return
  resolveEncryptionSecret()
}

function deriveKey(secret: string): Buffer {
  const cached = derivedKeyCache.get(secret)
  if (cached) return cached

  const derived = scryptSync(secret, KEY_SALT, KEY_LEN)
  // 正常只有 1 个 secret；设上限是为了避免「运行时反复换 secret」把内存拖成无界
  if (derivedKeyCache.size >= KEY_CACHE_MAX_ENTRIES) derivedKeyCache.clear()
  derivedKeyCache.set(secret, derived)
  return derived
}

type Envelope = EncryptedBlob & { keyVersion: string; encryptedDek: string }

function seal(plaintext: Buffer, key: Buffer, aad: string): EncryptedBlob {
  const iv = randomBytes(IV_LEN)
  const cipher = createCipheriv(ALGO, key, iv)
  cipher.setAAD(Buffer.from(aad))
  const data = Buffer.concat([cipher.update(plaintext), cipher.final()])
  return { iv: iv.toString("base64"), tag: cipher.getAuthTag().toString("base64"), data: data.toString("base64") }
}

function open(blob: EncryptedBlob, key: Buffer, aad = "") {
  if (!blob || typeof blob.iv !== "string" || typeof blob.tag !== "string" || typeof blob.data !== "string") {
    throw new Error("InvalidEncryptedPayload")
  }
  const iv = Buffer.from(blob.iv, "base64")
  const tag = Buffer.from(blob.tag, "base64")
  if (iv.length !== IV_LEN || tag.length !== 16) throw new Error("InvalidEncryptedPayload")
  const decipher = createDecipheriv(ALGO, key, iv)
  decipher.setAAD(Buffer.from(aad))
  decipher.setAuthTag(tag)
  return Buffer.concat([decipher.update(Buffer.from(blob.data, "base64")), decipher.final()])
}

function readBlob(stored: string): EncryptedBlob | Envelope {
  try {
    const blob = JSON.parse(stored)
    if (!blob || typeof blob !== "object") throw new Error()
    if ("keyVersion" in blob || "encryptedDek" in blob) {
      if (typeof blob.keyVersion !== "string" || typeof blob.encryptedDek !== "string") throw new Error()
    }
    return blob
  } catch {
    throw new Error("InvalidEncryptedPayload")
  }
}

function activeVersion() {
  const version = process.env.ENCRYPTION_KEY_VERSION?.trim() || "v1"
  if (!/^[A-Za-z0-9._-]{1,64}$/.test(version)) throw new Error("InvalidEncryptionKeyVersion")
  return version
}

function master(version: string) {
  if (version === activeVersion()) return deriveKey(resolveEncryptionSecret())
  const previous = JSON.parse(process.env.ENCRYPTION_PREVIOUS_KEYS || "{}")
  if (!Object.hasOwn(previous, version) || typeof previous[version] !== "string" || !previous[version].trim()) {
    throw new Error("MissingEncryptionKeyVersion")
  }
  return deriveKey(previous[version].trim())
}

function envelope(plaintext: string, keyVersion: string, encryptedDek: string, dek: Buffer) {
  const payload = seal(Buffer.from(plaintext), dek, JSON.stringify([keyVersion, encryptedDek]))
  return JSON.stringify({ keyVersion, encryptedDek, ...payload })
}

function decryptEnvelope(blob: Envelope, dek: Buffer) {
  try {
    return open(blob, dek, JSON.stringify([blob.keyVersion, blob.encryptedDek])).toString("utf8")
  } finally {
    dek.fill(0)
  }
}

/** Synchronous local provider for existing server callers. New writes use one random DEK per payload. */
export function encryptForStorage(plaintext: string): string {
  const version = activeVersion()
  const dek = randomBytes(KEY_LEN)
  try {
    const wrapped = seal(dek, master(version), version)
    return envelope(plaintext, version, Buffer.from(JSON.stringify(wrapped)).toString("base64"), dek)
  } finally {
    dek.fill(0)
  }
}

export function decryptFromStorage(stored: string): string {
  const blob = readBlob(stored)
  if (!("keyVersion" in blob)) {
    const key = deriveKey(resolveEncryptionSecret())
    try {
      return open(blob, key).toString("utf8")
    } catch (error) {
      // Unversioned ciphertext predates the envelope format. Its original key is v1.
      if (activeVersion() === "v1" || !process.env.ENCRYPTION_PREVIOUS_KEYS) throw error
      return open(blob, master("v1")).toString("utf8")
    }
  }
  const wrapped = JSON.parse(Buffer.from(blob.encryptedDek, "base64").toString())
  return decryptEnvelope(blob, open(wrapped, master(blob.keyVersion), blob.keyVersion))
}

export async function encryptRuntimeSecret(plaintext: string) {
  const provider = process.env.KMS_PROVIDER?.trim() || "local"
  if (provider === "local") return encryptForStorage(plaintext)
  const { kmsProvider } = await import("./kms")
  const kms = kmsProvider(provider)
  const dek = randomBytes(KEY_LEN)
  try {
    return envelope(plaintext, kms.keyVersion, await kms.wrap(dek), dek)
  } finally {
    dek.fill(0)
  }
}

export async function decryptRuntimeSecret(stored: string) {
  const blob = readBlob(stored)
  if (!("keyVersion" in blob) || !blob.keyVersion.includes(":")) return decryptFromStorage(stored)
  const { kmsProvider } = await import("./kms")
  const kms = kmsProvider(blob.keyVersion.split(":")[0])
  if (kms.keyVersion !== blob.keyVersion) throw new Error("UnexpectedKmsKey")
  return decryptEnvelope(blob, await kms.unwrap(blob.encryptedDek))
}
