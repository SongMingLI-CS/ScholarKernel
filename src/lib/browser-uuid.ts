/** Random, RFC 4122-compatible operation IDs, including HTTP LAN deployments. */
export function browserOperationId() {
  const source = globalThis.crypto
  if (source && typeof source.randomUUID === "function") return source.randomUUID()
  if (!source?.getRandomValues) throw new Error("SecureRandomUnavailable")
  const bytes = source.getRandomValues(new Uint8Array(16))
  bytes[6] = (bytes[6] & 0x0f) | 0x40
  bytes[8] = (bytes[8] & 0x3f) | 0x80
  return Array.from(bytes, (byte, i) => ([4, 6, 8, 10].includes(i) ? "-" : "") + byte.toString(16).padStart(2, "0")).join("")
}
