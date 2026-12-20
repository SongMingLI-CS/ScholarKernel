import { defineConfig } from "@playwright/test"
import { randomBytes } from "node:crypto"
import { existsSync } from "node:fs"
import { isAbsolute, resolve } from "node:path"

function disposableServices() {
  try {
    const db = new URL(process.env.DATABASE_URL ?? "")
    const redis = new URL(process.env.REDIS_URL ?? "")
    return [db, redis].every(u => ["127.0.0.1", "localhost"].includes(u.hostname) && u.port && !u.search && !u.hash)
      && ["postgres:", "postgresql:"].includes(db.protocol) && db.username === "sk_web" && db.pathname === "/testdb"
      && redis.protocol === "redis:" && redis.pathname === "/14"
  } catch { return false }
}

const dir = process.env.RUNNER_TEMP
if (process.env.SCHOLAR_TEST_HANDOFF !== "1" || process.env.SCHOLAR_TEST_HOSTED !== "1" ||
  !dir || !isAbsolute(dir) || !disposableServices() || process.env.PLAYWRIGHT_BASE_URL ||
  process.env.NEXT_PUBLIC_BASE_PATH || process.env.DIRECT_URL || process.env.WORKER_DATABASE_URL ||
  process.env.MIGRATION_DATABASE_URL || !existsSync(".next/standalone/server.js") ||
  ["", ".next/standalone/"].some(prefix =>
    [".env", ".env.local", ".env.production", ".env.production.local"].some(name => existsSync(prefix + name)))) {
  throw new Error("Handoff requires a clean standalone build with isolated loopback testdb, Web role and Redis /14")
}

const baseURL = "http://127.0.0.1:55475"
export default defineConfig({
  testDir: "./e2e", testMatch: "**/hosted-handoff.spec.ts",
  outputDir: resolve(dir, "handoff-results"),
  reporter: [["list"], ["json", { outputFile: resolve(dir, "handoff.json") }]],
  workers: 1, retries: 0, forbidOnly: true, timeout: 120_000, expect: { timeout: 20_000 },
  projects: [{ name: "chromium", use: { browserName: "chromium" } }],
  use: { baseURL, trace: "off", screenshot: "off", video: "off" },
  webServer: {
    command: "node .next/standalone/server.js",
    url: baseURL + "/api/health/ready", reuseExistingServer: false, timeout: 90_000, stdout: "ignore",
    env: {
      NODE_ENV: "production", HOSTNAME: "127.0.0.1", PORT: "55475", NEXT_TELEMETRY_DISABLED: "1",
      AUTH_URL: baseURL + "/api/auth", AUTH_TRUST_HOST: "true", AUTH_SINGLE_USER: "0",
      AUTH_SECRET: randomBytes(32).toString("hex"), ENCRYPTION_SECRET: randomBytes(32).toString("hex"),
      SCHOLAR_HOSTED_MODE: "1", SCHOLARLY_SEARCH: "0", PROJECT_FILE_HOSTING: "0",
      SCHOLAR_HOSTED_CHARGES_APPROVED: "0", AGENT_INLINE_EXECUTION: "0",
    },
  },
})
