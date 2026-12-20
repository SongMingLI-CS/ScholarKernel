// Upper bounds for conversion work. The PDF page bound controls coordinate extraction only.
export const PARSE_LIMITS = {
  multipartBytes: 8 * 1024 * 1024, responseBytes: 16 * 1024 * 1024,
  pdfStreamBytes: 32 * 1024 * 1024,
  textChars: 8_000_000, chunks: 5000, coordinatePages: 1500, coordinateBlocks: 5000,
} as const

export function validBox(box: unknown): box is [number, number, number, number] {
  return Array.isArray(box) && box.length === 4 &&
    box.every(v => Number.isFinite(v) && v >= 0 && v <= 1) && box[0] < box[2] && box[1] < box[3]
}

export function ensureTextBudget(text: string) {
  if (text.length > PARSE_LIMITS.textChars) throw new Error("TextBudgetExceeded")
}

export async function readBytes(input: Request | Response, limit: number) {
  if (Number(input.headers.get("content-length")) > limit) {
    await input.body?.cancel().catch(() => undefined)
    throw new Error("ByteBudgetExceeded")
  }
  if (!input.body) return new Uint8Array(0)
  const reader = input.body.getReader()
  const chunks: Uint8Array[] = []
  let n = 0
  try {
    for (;;) {
      const { value, done } = await reader.read()
      if (done) break
      n += value.byteLength
      if (n > limit) {
        await reader.cancel().catch(() => undefined)
        throw new Error("ByteBudgetExceeded")
      }
      if (value.byteLength) chunks.push(value)
    }
  } finally { reader.releaseLock() }
  const bytes = new Uint8Array(n)
  let pos = 0
  for (const chunk of chunks) { bytes.set(chunk, pos); pos += chunk.length }
  return bytes
}
