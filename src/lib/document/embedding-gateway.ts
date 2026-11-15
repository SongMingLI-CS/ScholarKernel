export type DenseEmbeddingBatch = {
  model: string
  revision: string
  dimensions: number
  vectors: number[][]
}

export type EmbeddingTask = "query" | "passage"

export type DenseEmbeddingProvider = {
  model: string
  revision: string
  dimensions: number
  embedBatch(texts: string[], task: EmbeddingTask, signal?: AbortSignal): Promise<DenseEmbeddingBatch>
}

const EMBEDDING_TIMEOUT_MS = 20_000
const EMBEDDING_BATCH_SIZE = 32

function normalizeVector(raw: unknown): number[] {
  if (!Array.isArray(raw) || raw.length === 0 || raw.some((value) => typeof value !== "number" || !Number.isFinite(value))) {
    throw new Error("InvalidEmbeddingVector")
  }
  const values = raw as number[]
  const norm = Math.sqrt(values.reduce((sum, value) => sum + value * value, 0))
  if (!Number.isFinite(norm) || norm <= 0) throw new Error("InvalidEmbeddingNorm")
  return values.map((value) => value / norm)
}

function loopbackEndpoint(raw: string): string {
  let endpoint: URL
  try {
    endpoint = new URL(raw)
  } catch {
    throw new Error("InvalidLocalEmbeddingEndpoint")
  }
  const hostname = endpoint.hostname.toLowerCase()
  if (
    !["http:", "https:"].includes(endpoint.protocol) ||
    !["localhost", "127.0.0.1", "[::1]"].includes(hostname) ||
    endpoint.username || endpoint.password
  ) {
    throw new Error("LocalEmbeddingEndpointMustUseLoopback")
  }
  return endpoint.toString()
}

function combineSignals(parent?: AbortSignal) {
  const controller = new AbortController()
  const abort = () => controller.abort(parent?.reason)
  if (parent?.aborted) abort()
  else parent?.addEventListener("abort", abort, { once: true })
  const timer = setTimeout(() => controller.abort(new Error("EmbeddingTimeout")), EMBEDDING_TIMEOUT_MS)
  return {
    signal: controller.signal,
    cleanup: () => {
      clearTimeout(timer)
      parent?.removeEventListener("abort", abort)
    },
  }
}

export function createHttpEmbeddingProvider(options: {
  endpoint: string
  model: string
  revision: string
  dimensions: number
}): DenseEmbeddingProvider {
  const endpoint = loopbackEndpoint(options.endpoint)
  if (!options.model.trim() || !options.revision.trim() || !Number.isInteger(options.dimensions) || options.dimensions <= 0) {
    throw new Error("InvalidEmbeddingModelConfiguration")
  }
  return {
    model: options.model,
    revision: options.revision,
    dimensions: options.dimensions,
    async embedBatch(texts, task, signal) {
      if (!texts.length) return { ...options, vectors: [] }
      const vectors: number[][] = []
      for (let offset = 0; offset < texts.length; offset += EMBEDDING_BATCH_SIZE) {
        const batch = texts.slice(offset, offset + EMBEDDING_BATCH_SIZE)
        const timeout = combineSignals(signal)
        let parsed: { model?: unknown; revision?: unknown; dimensions?: unknown; embeddings?: unknown }
        try {
          const response = await fetch(endpoint, {
            method: "POST",
            headers: { "content-type": "application/json" },
            body: JSON.stringify({ model: options.model, revision: options.revision, input: batch, task, normalize: true }),
            signal: timeout.signal,
          })
          if (!response.ok) throw new Error(`EmbeddingServiceHttp${response.status}`)
          parsed = await response.json() as typeof parsed
        } finally {
          timeout.cleanup()
        }
        if (parsed.model !== options.model || parsed.revision !== options.revision) throw new Error("EmbeddingServiceVersionMismatch")
        if (!Array.isArray(parsed.embeddings) || parsed.embeddings.length !== batch.length) throw new Error("EmbeddingBatchSizeMismatch")
        if (parsed.dimensions !== options.dimensions) throw new Error("EmbeddingDimensionsMismatch")
        for (const raw of parsed.embeddings) {
          const vector = normalizeVector(raw)
          if (vector.length !== options.dimensions) throw new Error("EmbeddingVectorDimensionsMismatch")
          vectors.push(vector)
        }
      }
      return { ...options, vectors }
    },
  }
}

export function configuredLocalEmbeddingProvider(): DenseEmbeddingProvider | null {
  const endpoint = process.env.LOCAL_EMBEDDING_API_URL?.trim()
  const revision = process.env.LOCAL_EMBEDDING_REVISION?.trim()
  if (!endpoint || !revision) return null
  return createHttpEmbeddingProvider({
    endpoint,
    model: process.env.LOCAL_EMBEDDING_MODEL?.trim() || "intfloat/multilingual-e5-small",
    revision,
    dimensions: Number(process.env.LOCAL_EMBEDDING_DIMENSIONS ?? "384"),
  })
}

export function cosineSimilarity(left: number[], right: number[]): number {
  if (!left.length || left.length !== right.length) return Number.NEGATIVE_INFINITY
  let dot = 0
  let leftNorm = 0
  let rightNorm = 0
  for (let index = 0; index < left.length; index += 1) {
    const a = left[index]!
    const b = right[index]!
    if (!Number.isFinite(a) || !Number.isFinite(b)) return Number.NEGATIVE_INFINITY
    dot += a * b
    leftNorm += a * a
    rightNorm += b * b
  }
  if (leftNorm <= 0 || rightNorm <= 0) return Number.NEGATIVE_INFINITY
  return dot / Math.sqrt(leftNorm * rightNorm)
}

export function readStoredEmbedding(value: unknown): number[] | null {
  try {
    return normalizeVector(value)
  } catch {
    return null
  }
}
