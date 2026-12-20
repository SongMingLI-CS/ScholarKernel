import { z } from "zod"

const passed = z.literal("passed")
const positive = z.number().int().positive()
const report = z.object({
  success: z.literal(true), numTotalTests: positive, numPassedTests: positive,
  numPendingTests: z.literal(0), numTodoTests: z.literal(0), numFailedTests: z.literal(0),
  testResults: z.array(z.object({
    name: z.string(), status: passed, assertionResults: z.array(z.object({ status: passed })).nonempty(),
  })).nonempty(),
})

// Vitest writes slash-separated names on Windows while node:path.resolve uses backslashes.
// Normalize separators only on drive-qualified paths, retaining the entire path and casing.
function suitePath(file: string) {
  return /^[a-z]:[\\/]/i.test(file) ? file.replaceAll("\\", "/") : file
}

export function summarizeTests(input: unknown, expected: string[]) {
  const { numTotalTests, numPassedTests, testResults } = report.parse(input)
  const remaining = new Set(expected.map(suitePath))
  if (remaining.size !== expected.length) throw new Error("Duplicate suite selection")
  let total = 0
  for (const file of testResults) {
    if (!remaining.delete(suitePath(file.name))) throw new Error("Unexpected or duplicate suite")
    total += file.assertionResults.length
  }
  if (remaining.size || total !== numTotalTests || total !== numPassedTests) throw new Error("Incomplete test run")
  return total
}
