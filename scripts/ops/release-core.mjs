import { createHash } from "node:crypto"
import { execFileSync } from "node:child_process"
import { readFileSync, readdirSync } from "node:fs"

const SHA = /^sha256:[a-f0-9]{64}$/
const REV = /^[a-f0-9]{40}$/
const IMAGE_KEYS = ["migrate", "worker", "web"]
export const DRILL_CHECKS = ["images", "splitRoles", "restore", "webFailover", "workerRecovery"]
const hash = value => "sha256:" + createHash("sha256").update(value).digest("hex")
const file = name => readFileSync(name, "utf8")
const git = (...args) => execFileSync("git", args, { encoding: "utf8", stdio: ["ignore", "pipe", "ignore"] }).trim()

export function migrationList() {
  return readdirSync("prisma/migrations", { withFileTypes: true })
    .filter(dir => dir.isDirectory()).map(dir => dir.name).sort().map(name => {
      if (!/^\d{14}_[A-Za-z0-9_]+$/.test(name)) throw new Error("Migration name")
      return { name, checksum: hash(file("prisma/migrations/" + name + "/migration.sql")).slice(7) }
    })
}

export function verifyLedger(expected, rows) {
  if (!expected.length || rows.length !== expected.length || expected.some((item, i) =>
    !rows[i]?.finished || item.name !== rows[i].name || item.checksum !== rows[i].checksum)) {
    throw new Error("Migration ledger mismatch")
  }
}

export function verifySupply(docker, compose, lock) {
  const pins = [...docker.matchAll(/^FROM (\S+) AS /gmi)].map(match => match[1])
  const dependencies = [...compose.matchAll(/^\s+image:\s*(\S+)$/gm)].map(match => match[1])
  const stages = [...docker.matchAll(/^FROM \S+ AS (\S+)$/gmi)].map(match => match[1])
  if (pins.length !== stages.length || pins.length !== docker.match(/^\s*FROM\s+/gmi)?.length || !/^node:22-bookworm-slim@sha256:[a-f0-9]{64}$/.test(pins[0]) ||
      pins.some((pin, n) => n > 0 && !stages.slice(0, n).includes(pin)) ||
      dependencies.length !== 2 || !/^pgvector\/pgvector:pg16@sha256:[a-f0-9]{64}$/.test(dependencies[0]) ||
      !/^redis:7-alpine@sha256:[a-f0-9]{64}$/.test(dependencies[1])) throw new Error("Image pins")
  const entries = Object.entries(lock.packages || {}).filter(([name]) => name)
  if (lock.lockfileVersion !== 3 || !entries.length || entries.some(([, pkg]) =>
    !/^https:\/\/registry\.npmjs\.org\//.test(pkg.resolved) || !/^sha512-[A-Za-z0-9+/]{86}==$/.test(pkg.integrity))) {
    throw new Error("Lockfile source or integrity")
  }
  return [pins[0], ...dependencies]
}

export function releasePlan() {
  const revision = git("rev-parse", "--verify", "HEAD")
  if (!REV.test(revision) || git("status", "--porcelain=v1", "--untracked-files=no") ||
      git("ls-files", "--others", "--", "src", "public", "prisma/migrations", "scripts/ops", "scripts/*.ts")) {
    throw new Error("Clean source checkout required")
  }
  const lock = file("package-lock.json")
  const pins = verifySupply(file("Dockerfile"), file("docker-compose.yml"), JSON.parse(lock))
  const migrations = migrationList()
  const payload = {
    revision, pins, lock: hash(lock), migrationCount: migrations.length, migrations,
    roles: hash(file("scripts/provision-roles.sql")), schemaHash: hash(file("prisma/schema.prisma")),
  }
  return {
    schema: "scholarkernel.release/v1", status: "planned", releaseId: hash(JSON.stringify(payload)), ...payload,
  }
}

export function transition(current, previous) {
  const { revision, pins, lock, migrationCount, migrations, roles, schemaHash } = previous
  const payload = { revision, pins, lock, migrationCount, migrations, roles, schemaHash }
  if (previous.schema !== current.schema || !REV.test(revision) || !migrationCount ||
      migrationCount !== migrations.length || hash(JSON.stringify(payload)) !== previous.releaseId) {
    throw new Error("Unrecognized previous release")
  }
  if (migrations.some((entry, i) => current.migrations[i]?.name !== entry.name ||
      current.migrations[i]?.checksum !== entry.checksum)) throw new Error("Migration history divergence")
  const unchanged = roles === current.roles && migrationCount === current.migrationCount && schemaHash === current.schemaHash
  return {
    from: previous.releaseId,
    strategy: unchanged ? "rolling-after-compatibility-review" : "drain-before-migration",
    rollback: unchanged ? "review-image-compatibility" : "restore-isolated-copy-before-cutover",
  }
}

function checkIds(images) {
  if (!IMAGE_KEYS.every(key => SHA.test(images[key])) ||
      new Set(IMAGE_KEYS.map(key => images[key])).size !== IMAGE_KEYS.length) throw new Error("Invalid image identifiers")
}

export function inspectImages(plan, inspected) {
  const commands = [
    ["npm", "run", "db:migrate"],
    ["node", "--import", "tsx", "src/worker/index.ts"],
    ["node", "server.js"],
  ]
  if (!Array.isArray(inspected) || inspected.length !== IMAGE_KEYS.length) throw new Error("Incomplete image set")
  const images = {}
  for (const [index, item] of inspected.entries()) {
    const cfg = item.Config
    if (item.Os !== "linux" || cfg.User !== "node" || cfg.WorkingDir !== "/app" ||
        cfg.Labels?.["org.opencontainers.image.revision"] !== plan.revision ||
        cfg.Labels?.["org.scholarkernel.release"] !== plan.releaseId ||
        JSON.stringify(cfg.Cmd) !== JSON.stringify(commands[index]) ||
        (index > 0 && !cfg.Env?.includes("NODE_ENV=production")) ||
        cfg.Env?.some(value => /(?:SECRET|PASSWORD|TOKEN|API_KEY|DATABASE_URL|DIRECT_URL|REDIS_URL)=/i.test(value))) {
      throw new Error("Image metadata mismatch")
    }
    images[IMAGE_KEYS[index]] = item.Id
  }
  checkIds(images)
  return images
}

export function verifyDrill(plan, report, now = Date.now()) {
  const age = now - Date.parse(report.completedAt)
  if (report.schema !== "scholarkernel.rehearsal/v1" || report.status !== "passed" ||
      report.releaseId !== plan.releaseId || report.revision !== plan.revision ||
      !Number.isFinite(age) || age < 0 || age > 24 * 3600 * 1000 ||
      DRILL_CHECKS.some(key => report.checks?.[key] !== true)) throw new Error("Missing or stale rehearsal evidence")
  checkIds(report.images)
}
