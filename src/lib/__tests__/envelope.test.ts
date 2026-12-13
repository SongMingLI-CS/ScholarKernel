import { createCipheriv, randomBytes, scryptSync } from "node:crypto"
import { afterEach, expect, it, vi } from "vitest"
import { encryptForStorage, decryptFromStorage } from "@/lib/crypto-server"

afterEach(() => vi.unstubAllEnvs())

it("wraps independent DEKs, authenticates versions and supports read-old/write-new rotation", () => {
  vi.stubEnv("ENCRYPTION_SECRET","legacy-master")
  vi.stubEnv("ENCRYPTION_KEY_VERSION","v1")
  const first = encryptForStorage("plaintext")
  const second = encryptForStorage("plaintext")
  expect(JSON.parse(first)).toMatchObject({keyVersion:"v1",encryptedDek:expect.any(String)})
  expect(JSON.parse(second).encryptedDek).not.toBe(JSON.parse(first).encryptedDek)
  vi.stubEnv("ENCRYPTION_PREVIOUS_KEYS",JSON.stringify({v1:"legacy-master"}))
  vi.stubEnv("ENCRYPTION_KEY_VERSION","v2")
  vi.stubEnv("ENCRYPTION_SECRET","new-master")
  expect(decryptFromStorage(first)).toBe("plaintext")
  expect(JSON.parse(encryptForStorage("new")).keyVersion).toBe("v2")
  expect(() => decryptFromStorage(JSON.stringify({...JSON.parse(first),keyVersion:"v2"}))).toThrow()
  expect(() => decryptFromStorage(JSON.stringify({...JSON.parse(first),encryptedDek:JSON.parse(second).encryptedDek}))).toThrow()
})

it("reads pre-envelope blobs using the deployment's original secret", () => {
  vi.stubEnv("ENCRYPTION_SECRET","old")
  const iv = randomBytes(12)
  const cipher = createCipheriv("aes-256-gcm",scryptSync("old","scholarkernel-runtime-keys",32),iv)
  const encrypted = Buffer.concat([cipher.update("legacy"),cipher.final()])
  const blob = {iv:iv.toString("base64"),data:encrypted.toString("base64"),tag:cipher.getAuthTag().toString("base64")}
  expect(decryptFromStorage(JSON.stringify(blob))).toBe("legacy")
})

it("roundtrips AWS envelopes with the SDK and binds reads to the configured KMS key", async () => {
  vi.stubEnv("KMS_PROVIDER", "aws")
  vi.stubEnv("AWS_KMS_KEY_ID", "alias/sk")
  vi.stubEnv("AWS_REGION", "us-east-1")
  let dek: Uint8Array | undefined
  const send = vi.fn(async ({input}) => {
    expect(input.KeyId).toBe("alias/sk")
    if (input.Plaintext) {
      dek = new Uint8Array(input.Plaintext)
      return { CiphertextBlob: new Uint8Array([1,2,3]) }
    }
    return { Plaintext: dek }
  })
  vi.doMock("@aws-sdk/client-kms", () => {
    class Command { constructor(readonly input: unknown) {} }
    return { KMSClient: class { send = send }, EncryptCommand: Command, DecryptCommand: Command }
  })
  try {
    const { encryptRuntimeSecret, decryptRuntimeSecret } = await import("../crypto-server")
    const value = await encryptRuntimeSecret("api-secret")
    expect(JSON.parse(value).keyVersion).toBe("aws:alias/sk")
    expect(await decryptRuntimeSecret(value)).toBe("api-secret")
    vi.stubEnv("AWS_KMS_KEY_ID", "alias/other")
    await expect(decryptRuntimeSecret(value)).rejects.toThrow("UnexpectedKmsKey")
    expect(send).toHaveBeenCalledTimes(2)
  } finally { vi.doUnmock("@aws-sdk/client-kms") }
})
