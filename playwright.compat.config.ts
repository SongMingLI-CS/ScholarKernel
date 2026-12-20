import { defineConfig } from "@playwright/test"
import { resolve } from "node:path"
import { compatibilityCases } from "./scripts/acceptance/recovery"
import recovery from "./playwright.recovery.config"

// The imported config enforces disposable inputs. This extra lane must not
// overwrite the single-run Chromium evidence used by the release gate.
export default defineConfig({
  ...recovery,
  grep: new RegExp(`\\[(${Object.values(compatibilityCases).flat().join("|")})\\]`),
  reporter: [["list"], ["json", { outputFile: resolve(process.env.RUNNER_TEMP!, "compat.json") }]],
  outputDir: resolve(process.env.RUNNER_TEMP!, "compat-results"),
  use: { ...recovery.use, launchOptions: { args: [] } },
  projects: [
    { name: "firefox", use: { browserName: "firefox" } },
    { name: "webkit", use: { browserName: "webkit", hasTouch: true } },
  ],
})
