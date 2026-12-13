/** KMS requests only ever contain a random data key or its encrypted form. */
export interface KmsProvider {
  keyVersion: string
  wrap(dek: Buffer): Promise<string>
  unwrap(wrapped: string): Promise<Buffer>
}

function required(name: string) {
  const value = process.env[name]?.trim()
  if (!value) throw new Error("Missing KMS configuration: " + name)
  return value
}

async function kmsRequest(url: string, headers: Record<string,string>, payload: Record<string,string>) {
  const response = await fetch(url, {
    method: "POST", headers: { ...headers, "Content-Type": "application/json" },
    redirect: "error", body: JSON.stringify(payload), signal: AbortSignal.timeout(5000),
  })
  if (!response.ok) throw new Error("KMS request failed")
  const json = await response.json()
  return json.data ?? json
}

function remoteProvider(keyVersion: string, call: (action: "encrypt" | "decrypt", payload: Record<string,string>) => Promise<unknown>): KmsProvider {
  return {
    keyVersion,
    async wrap(dek) {
      const value = await call("encrypt", { plaintext: dek.toString("base64") })
      if (typeof value !== "string" || !value) throw new Error("KMS ciphertext unavailable")
      return value
    },
    async unwrap(ciphertext) {
      const value = await call("decrypt", { ciphertext })
      if (typeof value !== "string" || Buffer.byteLength(value, "base64") !== 32) throw new Error("Invalid KMS data key")
      return Buffer.from(value, "base64")
    },
  }
}

export function kmsProvider(provider: string): KmsProvider {
  if (provider === "aws") {
    const key = required("AWS_KMS_KEY_ID")
    const region = required("AWS_REGION")
    const client = import("@aws-sdk/client-kms").then(sdk => ({
      sdk, kms: new sdk.KMSClient({ region, maxAttempts: 2 }),
    }))
    return remoteProvider("aws:" + key, async (action, payload) => {
      const { sdk, kms } = await client
      const options = { abortSignal: AbortSignal.timeout(5000) }
      try {
        if (action === "encrypt") {
          const command = new sdk.EncryptCommand({ KeyId: key, Plaintext: Buffer.from(payload.plaintext, "base64") })
          const result = await kms.send(command, options)
          return result.CiphertextBlob && Buffer.from(result.CiphertextBlob).toString("base64")
        }
        const command = new sdk.DecryptCommand({ KeyId: key, CiphertextBlob: Buffer.from(payload.ciphertext, "base64") })
        const result = await kms.send(command, options)
        return result.Plaintext && Buffer.from(result.Plaintext).toString("base64")
      } finally { kms.destroy?.() }
    })
  }
  if (provider === "vault") {
    const key = required("VAULT_TRANSIT_KEY")
    const address = new URL(required("VAULT_ADDR"))
    if (address.protocol !== "https:" && address.hostname !== "127.0.0.1") throw new Error("Vault requires TLS")
    if (!/^[\w.-]+$/.test(key) || key === "." || key === "..") throw new Error("Invalid Vault key name")
    return remoteProvider("vault:" + key, async (action, payload) => {
      const url = new URL("/v1/transit/" + action + "/" + key, address)
      const data = await kmsRequest(url.href, { "X-Vault-Token": required("VAULT_TOKEN") }, payload)
      return action === "encrypt" ? data.ciphertext : data.plaintext
    })
  }
  if (provider === "gcp") {
    const key = required("GCP_KMS_KEY_NAME")
    if (!/^projects\/[\w.-]+\/locations\/[\w-]+\/keyRings\/[\w-]+\/cryptoKeys\/[\w-]+$/.test(key)) {
      throw new Error("Invalid Cloud KMS key name")
    }
    return remoteProvider("gcp:" + key, async (action, payload) => {
      const url = "https://cloudkms.googleapis.com/v1/" + key + ":" + action
      const data = await kmsRequest(url, { Authorization: "Bearer " + required("GCP_KMS_ACCESS_TOKEN") }, payload)
      return action === "encrypt" ? data.ciphertext : data.plaintext
    })
  }
  throw new Error("Unsupported KMS provider")
}
