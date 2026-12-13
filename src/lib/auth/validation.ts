import { z } from "zod"

const emailSchema = z.string().trim().max(254).email().toLowerCase()

export function normalizedEmail(input: unknown): string | null {
  const parsed = emailSchema.safeParse(input)
  return parsed.success ? parsed.data : null
}

export function strongPassword(input: unknown): input is string {
  return typeof input === "string" && Buffer.byteLength(input, "utf8") <= 72 &&
    Array.from(input).length >= 12 && /\p{L}/u.test(input) && /\p{N}/u.test(input)
}

export const MAX_CREDENTIAL_BYTES = 16 * 1024
