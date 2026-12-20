import { execFileSync } from "node:child_process"
import { readFileSync, statSync, writeFileSync } from "node:fs"
import { resolve } from "node:path"
import { z } from "zod"
import { currentPlan } from "./io"
import { summarizeRecovery, summarizeCompatibility, summarizeHandoff } from "./recovery"
import { summarizeTests } from "./summarize"

// Runs only after all required CI steps succeeded. Keep detailed Vitest output out of artifacts.
try {
  const local = process.argv[2] === "--local"
  if (process.argv.length !== (local ? 3 : 2)) throw new Error("Unknown option")
  const env = z.object({
    RUNNER_TEMP: z.string().min(1), RESTRICTED_SUITES: z.string().trim().min(1),
  }).parse(process.env)
  const github = local ? null : z.object({
    GITHUB_RUN_ID: z.string().regex(/^[1-9]\d*$/), GITHUB_ACTIONS: z.literal("true"), GITHUB_SHA: z.string(),
  }).parse(process.env)
  const plan = currentPlan()
  if ((github && plan.revision !== github.GITHUB_SHA) || !statSync(".next/standalone/server.js").isFile()) {
    throw new Error("Build mismatch")
  }
  const json = (path: string): unknown => JSON.parse(readFileSync(path, "utf8"))
  const all = execFileSync("git", ["ls-files", "-z", "src"], { encoding: "utf8" })
    .split("\0").filter(file => /\.test\.tsx?$/.test(file)).map(file => resolve(file))
  const roles = env.RESTRICTED_SUITES.split(/\s+/).map(file => resolve(file))
  if (new Set(roles).size !== roles.length || !roles.every(file => all.includes(file))) throw new Error("Suites")
  const ordinary = summarizeTests(json(resolve(env.RUNNER_TEMP, "ordinary.json")), all.filter(f => !roles.includes(f)))
  const restricted = summarizeTests(json(resolve(env.RUNNER_TEMP, "restricted.json")), roles)
  const recovery = summarizeRecovery(json(resolve(env.RUNNER_TEMP, "recovery.json")))
  const compatibility = summarizeCompatibility(json(resolve(env.RUNNER_TEMP, "compat.json")))
  const handoff = summarizeHandoff(json(resolve(env.RUNNER_TEMP, "handoff.json")))
  const academic = z.object({
    suite: z.literal("Offline academic fixtures"), passed: z.literal(true), failures: z.tuple([]),
    cases: z.number().int().positive(),
  }).parse(json("evals/reports/quality.json"))
  const retrieval = z.object({
    suite: z.literal("Bilingual retrieval regression"), offline: z.literal(true), passed: z.literal(true),
    groups: z.array(z.object({
      language: z.enum(["zh", "en"]), queries: z.number().int().min(8), missed: z.literal(0), passed: z.literal(true),
      recallAt5: z.number().min(0.9).max(1), ndcgAt5: z.number().min(0.8).max(1), mrr: z.number().min(0.8).max(1),
    })).length(2),
  }).parse(json("evals/reports/retrieval-quality.json"))
  if (new Set(retrieval.groups.map(g => g.language)).size !== 2) throw new Error("Missing language")
  const ci = {
    schema: "scholarkernel.ci/v1", source: github ? "github-actions" : "local", run: github?.GITHUB_RUN_ID ?? null,
    revision: plan.revision, releaseId: plan.releaseId, completedAt: new Date().toISOString(),
    files: all.length, ordinary, restricted, recovery, compatibility, handoff, academic: academic.cases,
    checks: { lint: !!github, types: !!github, build: true, migrations: !!github, retrieval: true },
  }
  writeFileSync(resolve(env.RUNNER_TEMP, local ? "local.json" : "ci.json"), JSON.stringify(ci, null, 2) + "\n", { flag: "wx" })
} catch {
  console.error("Cannot issue CI evidence: check workflow context, suite coverage, offline reports and build.")
  process.exitCode = 1
}
