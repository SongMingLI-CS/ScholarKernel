import { createHash } from "node:crypto"
import { readFileSync } from "node:fs"
import { expect, it } from "vitest"
import {
  DRILL_CHECKS, inspectImages, migrationList, transition, verifyDrill, verifyLedger, verifySupply,
} from "../../../../scripts/ops/release-core.mjs"

const text = (name: string) => readFileSync(name, "utf8")
const sha = (digit: string) => "sha256:" + digit.repeat(64)
const revision = "f".repeat(40)
const plan = { releaseId: sha("a"), revision }
const now = Date.parse("2026-12-01T02:00:00Z")

it("pins all base images and requires immutable npm sources", () => {
  const docker = text("Dockerfile")
  const compose = text("docker-compose.yml")
  const lock = JSON.parse(text("package-lock.json"))
  expect(verifySupply(docker, compose, lock)).toHaveLength(3)
  expect(() => verifySupply(docker + "\nFROM alpine\n", compose, lock)).toThrow()
  expect(() => verifySupply(docker, compose.replace(/@sha256:[a-f0-9]{64}/, ""), lock)).toThrow()
  lock.packages["node_modules/invalid"] = { resolved: "https://registry.npmjs.org/pkg" }
  expect(() => verifySupply(docker, compose, lock)).toThrow()
})

it("rejects an incomplete, changed or unfinished migration history", () => {
  const expected = migrationList()
  const ledger = expected.map(item => ({ ...item, finished: true }))
  expect(() => verifyLedger(expected, ledger)).not.toThrow()
  expect(() => verifyLedger(expected, ledger.slice(1))).toThrow()
  expect(() => verifyLedger(expected, [...ledger, ledger[0]])).toThrow()
  expect(() => verifyLedger(expected, [{ ...ledger[0], finished: false }, ...ledger.slice(1)])).toThrow()
  expect(() => verifyLedger(expected, [{ ...ledger[0], checksum: "changed" }, ...ledger.slice(1)])).toThrow()
})

it("validates built image IDs, entrypoints, non-root users and release labels", () => {
  const images = [
    ["npm", "run", "db:migrate"], ["node", "--import", "tsx", "src/worker/index.ts"], ["node", "server.js"],
  ].map((Cmd, i) => ({
    Id: sha(String(i)), Os: "linux", Config: { User: "node", WorkingDir: "/app", Cmd, Env: ["NODE_ENV=production"],
      Labels: { "org.opencontainers.image.revision": revision, "org.scholarkernel.release": plan.releaseId } },
  }))
  expect(inspectImages(plan, images)).toMatchObject({ web: sha("2") })
  expect(() => inspectImages(plan, images.slice(0, 2))).toThrow()
  expect(() => inspectImages({ ...plan, revision: "old" }, images)).toThrow()
  images[1].Config.Env.push("DATABASE_URL=fixture")
  expect(() => inspectImages(plan, images)).toThrow()
  images[1].Config.Env.pop()
  images[0].Config.User = "root"
  expect(() => inspectImages(plan, images)).toThrow()
})

it("does not accept config-only, stale, partial or cross-revision drill reports", () => {
  const report = {
    schema: "scholarkernel.rehearsal/v1", ...plan, status: "passed", completedAt: new Date(now).toISOString(),
    checks: Object.fromEntries(DRILL_CHECKS.map((key: string) => [key, true])),
    images: { migrate: sha("0"), worker: sha("1"), web: sha("2") },
  }
  expect(() => verifyDrill(plan, report, now)).not.toThrow()
  expect(() => verifyDrill(plan, report, now + 86_400_001)).toThrow()
  expect(() => verifyDrill(plan, report, now - 1)).toThrow()
  for (const other of [{ status: "planned" }, { checks: {} }, { revision: "wrong" }, { images: {} }]) {
    expect(() => verifyDrill(plan, { ...report, ...other }, now)).toThrow()
  }
})

it("requires draining on schema or grants changes and blocks divergence or in-place rollback", () => {
  const payload = {
    revision, pins: [sha("1")], lock: sha("2"), migrationCount: 1,
    migrations: [{ name: "baseline", checksum: "1".repeat(64) }], roles: sha("3"), schemaHash: sha("4"),
  }
  const previous = {
    schema: "scholarkernel.release/v1", ...payload,
    releaseId: "sha256:" + createHash("sha256").update(JSON.stringify(payload)).digest("hex"),
  }
  expect(transition(previous, previous).strategy).toBe("rolling-after-compatibility-review")
  expect(transition({ ...previous, roles: sha("5") }, previous).strategy).toBe("drain-before-migration")
  expect(transition({ ...previous, migrationCount: 2, migrations: [...previous.migrations, { name: "new" }] },
    previous).rollback).toBe("restore-isolated-copy-before-cutover")
  expect(() => transition({ ...previous, migrations: [] }, previous)).toThrow()
  expect(() => transition({ ...previous, migrations: [{ name: "baseline", checksum: "changed" }] }, previous)).toThrow()
  expect(() => transition(previous, { ...previous, roles: sha("5") })).toThrow()
})

it("uses an explicit build context and keeps dev dependencies and migration SQL out of the Worker stage", () => {
  const docker = text("Dockerfile")
  const ignore = text(".dockerignore")
  expect(ignore.split(/\r?\n/).filter(line => line && !line.startsWith("#"))[0]).toBe("**")
  expect(ignore).toContain("**/.env*")
  expect(ignore).toContain("**/*.pem")
  expect(docker).not.toMatch(/^COPY\s+\.\s/m)
  expect(docker).toContain("npm ci --omit=dev --ignore-scripts")
  const worker = docker.split("FROM production-deps AS worker")[1].split("FROM base AS runner")[0]
  expect(worker).toContain("USER node")
  expect(worker).not.toContain("COPY prisma")
  expect(worker).not.toContain("/.next/")
})
