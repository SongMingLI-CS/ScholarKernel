import { describe, expect, it } from "vitest"
import { checkRelease, type Plan, type Stage } from "../../../../scripts/acceptance/gates"
import { recoveryCases, recoveryCount, summarizeRecovery, compatibilityCount, summarizeCompatibility, summarizeHandoff } from "../../../../scripts/acceptance/recovery"
import { summarizeTests } from "../../../../scripts/acceptance/summarize"

const now = Date.parse("2026-01-02T00:00:00Z")
const at = (minutesAgo: number) => new Date(now - minutesAgo * 60_000).toISOString()
const digest = (digit: string) => "sha256:" + digit.repeat(64)
const ids = { revision: "d".repeat(40), releaseId: digest("a") }
const plan: Plan = { ...ids, schema: "scholarkernel.release/v1", status: "planned", migrationCount: 3 }
const images = { web: digest("a"), worker: digest("b"), migrate: digest("c") }
const rollbackRevision = "e".repeat(40)
const window = (environment: string, ago: number) => ({
  schema: "scholarkernel.window/v1", ...ids, environment, images: { ...images },
  policySha256: digest("f"), start: at(ago), end: at(ago - 30), requests: 4000, errors: 4,
  rollbackRevision, rtoMs: 120000, rpoMs: 0,
  verified: {
    browser: "qa1", providers: "qa2", iam: "qa3", retention: "qa4", telemetry: "qa5",
    queue: "qa6", backup: "qa7", restore: "qa8", rollback: "qa9", review: "qa10",
  },
})
const replay = (environment: string, ago: number) => ({
  suite: "Model capture replay (operator-supplied provenance)", environment, release: ids.revision,
  first: at(ago - 1), last: at(ago - 29), status: "passed",
  groups: ["citation", "planner", "peerReview"].flatMap(operation => ["zh", "en"].map(language => ({
    operation, language, model: "fixture", total: 100, papers: 2, passed: 100,
    target: operation === "planner" ? 0.99 : 0.98, rate: 1, errors: 0, timeouts: 0, p95Ms: 3000,
    citations: operation === "citation" ? { checked: 100, supported: 100, rate: 1 } : undefined,
    status: "passed",
  }))),
})
function inputs() {
  return {
    "ci.json": {
      schema: "scholarkernel.ci/v1", ...ids, source: "github-actions", run: "123", completedAt: at(190),
      ordinary: 12, restricted: 4, files: 5, academic: 9, recovery: recoveryCount, compatibility: compatibilityCount, handoff: 1,
      checks: { lint: true, types: true, build: true, migrations: true, retrieval: true },
    },
    "rehearsal.json": {
      schema: "scholarkernel.rehearsal/v1", ...ids, status: "passed", completedAt: at(160), images: { ...images },
      checks: { images: true, splitRoles: true, restore: true, webFailover: true, workerRecovery: true },
    },
    "policy.json": {
      schema: "scholarkernel.policy/v1", ...ids, approval: "change-123", approvedAt: at(180), rollbackRevision,
      minRequests: 2000, minDurationMs: 1200000, maxErrorRate: 0.002, maxAgentP95Ms: 4000,
      maxRpoMs: 0, maxRtoMs: 180000,
    },
    "staging.json": window("staging", 120),
    "staging-replay.json": replay("staging", 120),
    "production.json": window("production", 60),
    "production-replay.json": replay("production", 60),
  }
}
function run(files: Record<string, unknown>, stage: Stage = "promote") {
  return checkRelease(plan, stage, file => files[file] ? { value: files[file], sha256: digest("f") } : undefined, now)
}

describe("release evidence cannot silently promote", () => {
  it("keeps the three reviews separate and never performs a deployment", () => {
    const file = inputs()
    for (const stage of ["candidate", "canary", "promote"] as const) {
      expect(run(file, stage)).toMatchObject({ decision: "eligible-for-review", deployed: false })
    }
    const { "production.json": _one, "production-replay.json": _two, ...before } = file
    expect(run(before, "canary").decision).toBe("eligible-for-review")
    expect(run(before).decision).toBe("blocked")
    expect(run({}, "candidate").gates.map(g => g.status)).toEqual(["missing", "missing"])
  })
  const invalid: [string, (f: ReturnType<typeof inputs>) => void][] = [
    ["non-CI origin", f => f["ci.json"].source = "local"],
    ["incomplete browser run", f => f["ci.json"].recovery--],
    ["missing browser engine", f => f["ci.json"].compatibility--],
    ["missing three-browser handoff", f => Reflect.deleteProperty(f["ci.json"], "handoff")],
    ["duplicated handoff", f => f["ci.json"].handoff++],
    ["stale CI", f => f["ci.json"].completedAt = at(8 * 1440)],
    ["too old for deployment", f => f["rehearsal.json"].completedAt = at(1441)],
    ["duplicate image", f => f["rehearsal.json"].images.worker = digest("a")],
    ["no restore", f => f["rehearsal.json"].checks.restore = false],
    ["wrong revision", f => f["rehearsal.json"].revision = rollbackRevision],
    ["wrong release fingerprint", f => f["staging.json"].releaseId = digest("b")],
    ["different image", f => f["production.json"].images.worker = digest("f")],
    ["late policy", f => f["policy.json"].approvedAt = at(90)],
    ["unbound policy", f => f["staging.json"].policySha256 = digest("0")],
    ["self rollback", f => f["policy.json"].rollbackRevision = ids.revision],
    ["no rollback review", f => f["staging.json"].verified.rollback = ""],
    ["rollback time", f => f["staging.json"].rtoMs = 180001],
    ["data loss", f => f["production.json"].rpoMs = 1],
    ["high error rate", f => f["production.json"].errors = 10],
    ["low volume", f => f["production.json"].requests = 1900],
    ["reversed windows", f => f["production.json"].start = at(130)],
    ["future window", f => f["production.json"].end = at(-1)],
    ["substituted staging", f => f["production-replay.json"].environment = "staging"],
    ["outside capture window", f => f["production-replay.json"].first = at(75)],
    ["bad tail", f => f["production-replay.json"].groups[0].p95Ms = 4100],
    ["duplicated group", f => f["staging-replay.json"].groups[0].language = "en"],
    ["too few papers", f => f["staging-replay.json"].groups[0].papers = 1],
    ["censored timeouts", f => f["staging-replay.json"].groups[0].timeouts = 10],
    ["masked misses", f => f["staging-replay.json"].groups[0].passed = 90],
    ["citation-key mismatch", f => f["staging-replay.json"].groups[0].citations!.supported = 90],
  ]
  it.each(invalid)("blocks %s", (_, corrupt) => {
    const files = inputs()
    corrupt(files)
    expect(run(files).decision).toBe("blocked")
  })
  it("does not echo an untrusted value", () => {
    const result = run({ "ci.json": { run: "confidential" } }, "candidate")
    expect(result.gates[0].status).toBe("invalid")
    expect(JSON.stringify(result)).not.toContain("confidential")
  })
})

it("requires all selected Vitest files and all assertions to pass with no skips", () => {
  const suite = { name: "a", status: "passed", assertionResults: [{ status: "passed" }] }
  const report = {
    success: true, numTotalTests: 1, numPassedTests: 1, numPendingTests: 0, numTodoTests: 0, numFailedTests: 0,
    testResults: [suite],
  }
  expect(summarizeTests(report, ["a"])).toBe(1)
  const windows = { ...report, testResults: [{ ...suite, name: "F:/repo/src/a.test.ts" }] }
  expect(summarizeTests(windows, [String.raw`F:\repo\src\a.test.ts`])).toBe(1)
  expect(() => summarizeTests(windows, ["D:/repo/src/a.test.ts"])).toThrow()
  expect(() => summarizeTests(windows, ["F:/repo/src/A.test.ts"])).toThrow()
  expect(() => summarizeTests(windows, ["F:/repo/src/a.test.ts", String.raw`F:\repo\src\a.test.ts`])).toThrow()
  expect(() => summarizeTests(report, ["a", "a"])).toThrow()
  expect(() => summarizeTests(report, ["a", "b"])).toThrow()
  expect(() => summarizeTests({ ...report, numPendingTests: 1 }, ["a"])).toThrow()
  expect(() => summarizeTests({ ...report, testResults: [suite, suite] }, ["a"])).toThrow()
})

function browserReport() {
  return {
    stats: { expected: recoveryCount, flaky: 0, skipped: 0, unexpected: 0 }, errors: [],
    suites: Object.entries(recoveryCases).map(([file, ids]) => ({
      file, specs: ids.map(id => ({
        title: `[${id}] fixture`, id: String(id), ok: true, file,
        tests: [{
          projectName: "chromium", expectedStatus: "passed", status: "expected",
          results: [{ retry: 0, status: "passed", errors: [] }],
        }],
      })),
    })),
  }
}

it("requires one passing Chromium result per recovery case in the approved suite", () => {
  expect(summarizeRecovery(browserReport())).toBe(recoveryCount)
  const changes: Array<(report: ReturnType<typeof browserReport>) => void> = [
    r => { r.suites.pop() },
    r => { r.suites.push(r.suites[0]) },
    r => { r.suites[1].specs.pop() },
    r => { r.suites[0].specs[0].title = r.suites[0].specs[1].title },
    r => { r.suites[0].specs[0].file = r.suites[2].file },
    r => { r.suites[0].specs[0].tests[0].projectName = "other" },
    r => { r.suites[0].specs[0].tests[0].status = "flaky" },
    r => { r.suites[0].specs[0].tests[0].expectedStatus = "failed" },
    r => { r.suites[0].specs[0].tests[0].results[0].status = "skipped" },
    r => { r.suites[0].specs[0].tests[0].results[0].retry = 1 },
    r => { r.stats.skipped++ },
    r => { r.stats.expected-- },
  ]
  for (const corrupt of changes) {
    const report = browserReport()
    corrupt(report)
    expect(() => summarizeRecovery(report)).toThrow()
  }
  expect(() => summarizeRecovery({ ...browserReport(), errors: [{}] })).toThrow()
})

it("checks the full named case matrix for Firefox and WebKit independently of Chromium", () => {
  const make = () => {
    const r = browserReport()
    r.stats.expected = 10
    for (const suite of r.suites) {
      suite.specs = suite.specs.filter(s => ["J1-refresh", "J2-approval", "C4-download", "UX-compact", "L2-switch"].includes(s.id))
        .flatMap(s => ["firefox", "webkit"].map(projectName => ({
          ...s, id: s.id + projectName, tests: [{ ...s.tests[0], projectName }],
        })))
    }
    return r
  }
  expect(summarizeCompatibility(make())).toBe(10)
  const changes: Array<(r: ReturnType<typeof make>) => void> = [
    r => { r.suites[1].specs[0].tests[0].projectName = "webkit" },
    r => { r.suites[1].specs[1].title = "[C1-reload] fixture" },
    r => { r.suites[0].specs.pop() },
    r => { r.suites[0].specs[0].tests[0].results[0].retry = 1 },
    r => { r.suites[0].specs[0].tests[0].status = "skipped" },
    r => { r.suites[0].specs[0].id = r.suites[0].specs[1].id },
    r => { r.stats.flaky++ },
  ]
  for (const change of changes) {
    const report = make()
    change(report)
    expect(() => summarizeCompatibility(report)).toThrow()
  }
  expect(() => summarizeCompatibility(browserReport())).toThrow()
  expect(() => summarizeRecovery(make())).toThrow()
})

it("requires one same-account handoff with no retries or substituted workspace tests", () => {
  const report = browserReport()
  const file = "hosted-handoff.spec.ts"
  report.stats.expected = 1
  const spec = report.suites[0].specs[0]
  report.suites = [{ file, specs: [{ ...spec, title: "[C2-handoff] fixture", file }] }]
  expect(summarizeHandoff(report)).toBe(1)
  expect(() => summarizeHandoff(browserReport())).toThrow()
  spec.tests[0].results[0].retry = 1
  expect(() => summarizeHandoff(report)).toThrow()
})
