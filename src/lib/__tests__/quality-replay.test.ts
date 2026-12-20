import { describe, expect, it } from "vitest"
import { evaluateSamples, validPlan, completeReview } from "../../../evals/quality"

const lookup = { id: "1", type: "research", provider: "cloud", status: "pending", input: { query: "retrieval" } }
const review = [
  "## Summary", "The paper examines retrieval.", "## Strengths", "Ablations included.",
  "## Weaknesses", "Single corpus.", "## Score", "8/10: Results are reproducible.",
  "## Final Recommendation", "Accept",
].join("\n")
const sample = {
  id: "test", language: "en", environment: "staging", release: "release-a", model: "model-1",
  paperSha256: "a".repeat(64), at: "2026-01-01T00:00:00Z", durationMs: 50,
  operation: "citation", outcome: "ok", output: "Claim [1].",
  audit: {
    reviewedAll: true, sources: [{ source_id: "1", title: "Paper A", url: "https://example.org/a" }],
    references: [{ key: "[1]", locator: "p. 2", supported: true }],
  },
}
function citation(row: unknown) {
  return evaluateSamples([row]).groups.find(g => g.language === "en" && g.operation === "citation")!
}

describe("model capture replay", () => {
  it("requires human evidence in addition to valid reference IDs", () => {
    expect(citation(sample)).toMatchObject({ passed: 1, citations: { checked: 1, supported: 1, rate: 1 } })
    const mixed = citation({
      ...sample, output: "Claim [1,2].",
      audit: { ...sample.audit, references: [...sample.audit.references, { key: "[2]", locator: "unknown", supported: false }] },
    })
    expect(mixed).toMatchObject({ passed: 0, citations: { checked: 2, supported: 1, rate: 0.5 } })
    for (const bad of [
      { output: "No citation.\n## References\n[1] Paper A" }, { output: "No citation." }, { output: "Unknown [2]." }, { output: "Claim [1] 10.5555/unknown." },
      { audit: undefined }, { audit: { ...sample.audit, reviewedAll: false } },
      { audit: { ...sample.audit, references: [{ key: "[1]", locator: "p.2", supported: false }] } },
      { audit: { ...sample.audit, references: [{ key: "[2]", locator: "p.2", supported: true }] } },
    ]) expect(citation({ ...sample, ...bad }).passed).toBe(0)
  })
  it("does not turn a recovered plan, remote file lookup or fallback into raw planner success", () => {
    expect(validPlan(JSON.stringify({ tasks: [lookup] }))).toBe(true)
    expect(validPlan("Here is a plan: " + JSON.stringify([lookup]))).toBe(false)
    for (const list of [[], [lookup, lookup], [{ ...lookup, input: {} }], [{ ...lookup, type: "xyz" }],
      [{ ...lookup, type: "read_file", input: { path: "https://example.org/a.ts" } }],
      [{ ...lookup, type: "read_file", input: { path: "../foreign.ts" } }],
      [{ ...lookup, status: "error" }], [{ ...lookup, metadata: { fallback: true } }],
    ]) expect(validPlan(JSON.stringify(list))).toBe(false)
  })
  it("checks the final chair template including score explanation and recommendation", () => {
    expect(completeReview(review)).toBe(true)
    for (const bad of [review.replace("8/10", "11/10"), review.replace("8/10", "7.5/10"),
      review.replace("8/10", "8/20"), review.replace(": Results are reproducible.", ""),
      review.replace("Ablations included.", ""), review.replace("Accept", "Undecided"),
      "```\n" + review + "\n```", review + "\n## Summary\nRepeated",
    ]) expect(completeReview(bad)).toBe(false)
  })
  it("reports nearest-rank P95 including errors/timeouts; empty cohorts cannot pass", () => {
    const samples = Array.from({ length: 20 }, (_, i) => ({
      ...sample, id: String(i), durationMs: i + 1, ...(i >= 18 && { outcome: i === 19 ? "timeout" : "error", output: undefined, audit: undefined }),
    }))
    const report = evaluateSamples(JSON.parse(JSON.stringify(samples)))
    expect(report.status).toBe("insufficient")
    expect(report.groups).toHaveLength(6)
    expect(report.groups.find(g => g.total)).toMatchObject({
      total: 20, passed: 18, errors: 1, timeouts: 1, rate: 0.9, p95Ms: 19,
    })
    expect(report.groups.find(g => !g.total)).toMatchObject({ rate: null, p95Ms: null })
    for (const secret of ["Claim", "Paper A", "example.org", "p. 2"]) expect(JSON.stringify(report)).not.toContain(secret)
  })
  it("rejects duplicate requests, mixed runs, invalid latencies and empty input", () => {
    expect(() => evaluateSamples([])).toThrow()
    expect(() => evaluateSamples([sample, sample])).toThrow()
    for (const invalid of [{ durationMs: -5 }, { language: "invalid" }, { environment: "production" },
      { release: "another" }, { model: "different" }, { token: "sensitive" }]) {
      expect(() => evaluateSamples([sample, { ...sample, id: "other", ...invalid }])).toThrow()
    }
  })
  it("requires both languages for every operation and applies the thresholds independently", () => {
    const rows = ["zh", "en"].flatMap(language => ["citation", "planner", "peerReview"].flatMap(operation =>
      Array.from({ length: 100 }, (_, i) => ({
        ...sample, language, operation, id: [language, operation, i].join("-"), paperSha256: i.toString(16).padStart(64, "0"),
        audit: operation === "citation" ? sample.audit : undefined,
        output: i < (operation === "planner" ? 1 : 2) ? "" :
          operation === "planner" ? JSON.stringify([lookup]) : operation === "peerReview" ? review : sample.output,
      }))))
    expect(evaluateSamples(rows).status).toBe("passed")
    expect(evaluateSamples(rows.slice(1)).status).toBe("insufficient")
    expect(evaluateSamples(rows.map(row => ({ ...row, paperSha256: sample.paperSha256 }))).status).toBe("insufficient")
    rows[101].output = "invalid"
    expect(evaluateSamples(rows).status).toBe("failed")
  })
})
