import { z } from "zod"
import type { JobSubmission } from "@/lib/agent-job-protocol"

export const jobIdentifier = z.string().regex(/^[A-Za-z0-9_-]{1,128}$/)
export const jobProviders = ["openai", "anthropic", "google", "deepseek_openai_compat", "ollama"] as const
const providers = z.enum(jobProviders)
const jobSchema = z.object({
  userInput: z.string().trim().min(1).max(200_000),
  provider: z.object({
    providerId: providers,
    model: z.string().trim().min(1).max(200),
  }).strict(),
  chatHistory: z.array(z.object({
    role: z.enum(["user", "assistant", "system"]),
    content: z.string().max(200_000),
  })).max(40).optional(),
  inference: z.object({
    temperature: z.number().min(0).max(2).optional(),
    maxTokens: z.number().int().min(1).max(128_000).optional(),
    contextLimit: z.number().int().min(1).max(1_000_000).optional(),
  }).optional(),
  planRetryMessage: z.string().max(8000).optional(),
  localOnly: z.literal(false).optional(),
  projectId: jobIdentifier.optional(),
  conversationId: jobIdentifier.optional(),
  assistantMessageId: jobIdentifier.optional(),
  userMessageId: jobIdentifier.optional(),
  lang: z.enum(["zh", "en"]).optional(),
}).strict().refine((input) =>
  Boolean(input.conversationId) === Boolean(input.assistantMessageId) &&
  (!input.userMessageId || (input.conversationId && input.userMessageId !== input.assistantMessageId))
)

export function parseJobSubmission(text: string): JobSubmission | null {
  let value: unknown
  try {
    value = JSON.parse(text)
  } catch {
    return null
  }
  const parsed = jobSchema.safeParse(value)
  return parsed.success ? parsed.data : null
}
