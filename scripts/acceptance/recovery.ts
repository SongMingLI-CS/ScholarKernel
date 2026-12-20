import { z } from "zod"

// Stable case IDs survive corrections to the human-readable titles. Do not
// substitute a different spec, a second successful retry or an expected failure.
export const recoveryCases = {
  "agent-job-reconnect.spec.ts": ["J1-refresh", "J2-cleared", "J2-completed"],
  "conversation-safety.spec.ts": ["J2-approval", "C1-reload", "C2-conflict", "C7-memory", "C4-download", "C5-import", "R5-consent", "R6-metrics", "UX-compact"],
  "library-safety.spec.ts": ["L2-switch", "L1-signed", "L1-uploaded", "L1-confirmed"],
} as const
export const recoveryCount = Object.values(recoveryCases).flat().length

export const compatibilityCases = {
  "agent-job-reconnect.spec.ts": ["J1-refresh"],
  "conversation-safety.spec.ts": ["J2-approval", "C4-download", "UX-compact"],
  "library-safety.spec.ts": ["L2-switch"],
} as const
const engines = ["firefox", "webkit"] as const
export const compatibilityCount = Object.values(compatibilityCases).flat().length * engines.length

const passed = z.literal("passed")
const empty = z.tuple([])
const report = z.object({
  stats: z.object({ expected: z.number().int().positive(), skipped: z.literal(0), unexpected: z.literal(0), flaky: z.literal(0) }),
  errors: empty,
  suites: z.array(z.object({
    file: z.string(), suites: empty.optional(),
    specs: z.array(z.object({
      file: z.string(), title: z.string(), id: z.string().min(1), ok: z.literal(true),
      tests: z.tuple([z.object({
        projectName: z.string(), expectedStatus: passed, status: z.literal("expected"),
        results: z.tuple([z.object({ status: passed, retry: z.literal(0), errors: empty, error: z.undefined() })]),
      })]),
    })).nonempty(),
  })).nonempty(),
})

function verifyRun(input: unknown, cases: Record<string, readonly string[]>, browsers: readonly string[], count: number) {
  const remaining = new Map(Object.entries(cases).map(([file, ids]) =>
    [file, new Set(ids.flatMap(id => browsers.map(browser => `${browser}:${id}`)))]))
  const seen = new Set<string>()
  const run = report.parse(input)
  if (run.stats.expected !== count) throw new Error("Incomplete browser matrix")
  for (const suite of run.suites) {
    const expected = remaining.get(suite.file)
    if (!expected) throw new Error("Unexpected browser suite")
    remaining.delete(suite.file)
    for (const spec of suite.specs) {
      const id = /^\[([A-Za-z0-9-]+)\] /.exec(spec.title)?.[1]
      const browser = spec.tests[0].projectName
      if (!id || spec.file !== suite.file || seen.has(spec.id) || !expected.delete(`${browser}:${id}`)) {
        throw new Error("Unexpected browser case")
      }
      seen.add(spec.id)
    }
    if (expected.size) throw new Error("Missing browser case")
  }
  if (remaining.size || seen.size !== count) throw new Error("Incomplete browser run")
  return seen.size
}

export function summarizeRecovery(input: unknown) {
  return verifyRun(input, recoveryCases, ["chromium"], recoveryCount)
}

export function summarizeCompatibility(input: unknown) {
  return verifyRun(input, compatibilityCases, engines, compatibilityCount)
}

export function summarizeHandoff(input: unknown) {
  return verifyRun(input, { "hosted-handoff.spec.ts": ["C2-handoff"] }, ["chromium"], 1)
}
