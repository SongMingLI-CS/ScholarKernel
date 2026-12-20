import { defineConfig } from "@playwright/test"
import { existsSync } from "node:fs"
import { isAbsolute, resolve } from "node:path"
import { recoveryCases } from "./scripts/acceptance/recovery"

// This lane writes and removes synthetic data. Require a dedicated checkout,
// disposable local database, no dotenv file and a freshly started app.
function fixtureDatabase() {
  try {
    const db = new URL(process.env.DATABASE_URL ?? "")
    return ["postgres:", "postgresql:"].includes(db.protocol) &&
      ["127.0.0.1", "localhost"].includes(db.hostname) && db.pathname === "/testdb" &&
      !db.search && !db.hash && !!db.port
  } catch { return false }
}
const dir = process.env.RUNNER_TEMP
if (process.env.SCHOLAR_TEST_JOB_BROWSER !== "1" || !dir || !isAbsolute(dir) || !fixtureDatabase() ||
  process.env.PLAYWRIGHT_BASE_URL || process.env.SCHOLAR_HOSTED_MODE === "1" ||
  [".env", ".env.local", ".env.development", ".env.development.local"].some(file => existsSync(file))) {
  throw new Error("Recovery tests require a clean disposable checkout, loopback testdb and isolated RUNNER_TEMP")
}

const baseURL = "http://127.0.0.1:55470"
process.env.NEXT_PUBLIC_BASE_PATH = ""
process.env.SCHOLAR_TEST_OLLAMA_PORT = "55471"
export default defineConfig({
  testDir: "./e2e",
  testMatch: Object.keys(recoveryCases).map(file => "**/" + file),
  outputDir: resolve(dir, "recovery-results"),
  reporter: [["list"], ["json", { outputFile: resolve(dir, "recovery.json") }]],
  workers: 1, retries: 0, forbidOnly: true, timeout: 120_000,
  expect: { timeout: 25_000 },
  projects: [{ name: "chromium", use: { browserName: "chromium" } }],
  use: {
    baseURL, viewport: { width: 1440, height: 940 },
    launchOptions: {
      args: ["--disable-background-networking", "--host-resolver-rules=MAP * ~NOTFOUND, EXCLUDE 127.0.0.1, EXCLUDE localhost"],
    },
  },
  webServer: {
    command: "node node_modules/next/dist/bin/next dev --hostname 127.0.0.1 --port 55470",
    url: baseURL, reuseExistingServer: false, timeout: 180_000, stdout: "ignore",
    env: {
      NODE_ENV: "development", NEXT_TELEMETRY_DISABLED: "1", NEXT_PUBLIC_BASE_PATH: "",
      SCHOLAR_HOSTED_MODE: "0", SCHOLARLY_SEARCH: "0", AGENT_INLINE_EXECUTION: "1",
      AGENT_OLLAMA_BASE_URL: "http://127.0.0.1:55471/api", REDIS_URL: "",
      DIRECT_URL: "", MIGRATION_DATABASE_URL: "", WORKER_DATABASE_URL: "",
    },
  },
})
