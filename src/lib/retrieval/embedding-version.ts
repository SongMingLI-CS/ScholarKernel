import { createHash } from "node:crypto"

/**
 * Identifies a vector space, not a credential. Bump the explicit revision
 * whenever an endpoint serves new weights under an unchanged model alias.
 * Keep the offline algorithm revision in sync with localEmbedding.
 */
export function embeddingVersion(localOnly = false): string {
  const endpoint = !localOnly && process.env.EMBEDDING_API_URL
  const source = endpoint
    ? ["remote", endpoint, process.env.EMBEDDING_MODEL || "text-embedding-3-small"]
    : ["offline", "signed-feature-hashing-v1"]
  return createHash("sha256")
    .update(JSON.stringify([...source, 1536, process.env.EMBEDDING_MODEL_VERSION || ""]))
    .digest("hex")
}
