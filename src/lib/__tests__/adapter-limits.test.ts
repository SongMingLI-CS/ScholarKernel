import { afterEach, expect, it, vi } from "vitest"
import { generateText, streamText } from "ai"
import { buildGenModelForActiveProvider, consumeStreamTextOutput, llmCallSettings } from "../agent/llm-utils"

afterEach(() => { vi.unstubAllGlobals(); vi.unstubAllEnvs() })

// Keep the real locked SDK adapters and replace only the last transport.
// Retain discriminants, model and limit, never headers or messages.
const adapters = [
  ["openai", "gpt-4o-mini", "max_tokens"],
  ["deepseek_openai_compat", "deepseek-reasoner", "max_tokens"],
  ["anthropic", "claude-sonnet-4", "max_tokens"],
  ["google", "gemini-2.0-flash", "maxOutputTokens"],
  ["ollama", "fixture", "num_predict"],
] as const
const fixture = { openai: "fixture", google: "fixture", anthropic: "fixture", deepseek: "fixture" }
it.each(adapters)("serializes the chosen %s model and limit for generation and streaming", async (providerId, model, name) => {
  const calls: { limit: number; model: string }[] = []
  vi.stubGlobal("fetch", async (url: RequestInfo | URL, options?: RequestInit) => {
    const req = new Request(url, options)
    const body = await req.json()
    const params = body.generationConfig ?? body.options ?? body
    calls.push({ limit: params[name], model: body.model ?? (new URL(req.url).pathname.includes("/" + model + ":") ? model : "") })
    return new Response("transport fixture", { status: 422 })
  })
  const handle = buildGenModelForActiveProvider({ providerId, model, baseUrl: "http://127.0.0.1:1" }, fixture)
  for (const limit of [1, 512, 1024, 8192, undefined]) {
    const args = { model: handle, prompt: "fixture", ...llmCallSettings(undefined, limit) }
    await expect(generateText(args)).rejects.toThrow()
    const result = streamText({ ...args, onError: () => {} })
    await expect(consumeStreamTextOutput(result, () => {})).rejects.toThrow()
    expect(calls.splice(0)).toEqual(Array(2).fill({ limit: limit ?? 1024, model }))
  }
})

it.each(["stop", "length", "missing"])("requires an Ollama completion frame (%s)", async reason => {
  const frame = { model: "fixture", message: { role: "assistant", content: "reply" }, done: false }
  const frames: object[] = [frame]
  if (reason !== "missing") frames.push({ ...frame, message: { role: "assistant", content: "" }, done: true, done_reason: reason })
  vi.stubGlobal("fetch", async () => new Response(frames.map(f => JSON.stringify(f) + "\n").join(""), {
    headers: { "Content-Type": "application/x-ndjson" },
  }))
  const model = buildGenModelForActiveProvider({ providerId: "ollama", model: "fixture", baseUrl: "http://127.0.0.1:1" }, {})
  const result = streamText({ model, prompt: "fixture", ...llmCallSettings(), onError: () => {} })
  const value = consumeStreamTextOutput(result, () => {})
  if (reason === "stop") await expect(value).resolves.toBe("reply")
  else await expect(value).rejects.toThrow("IncompleteOutput")
})
