import { z } from "zod"

// Shared by runtime and offline preflight; no provider or database imports.
export const modelRoutes = z.record(z.array(z.object({
  providerId: z.enum(["openai", "deepseek_openai_compat", "google", "anthropic"]),
  model: z.string().regex(/^[a-zA-Z0-9_.:/-]{1,150}$/),
}).strict()).min(1).max(5))
