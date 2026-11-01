import { defineConfig } from "@playwright/test"

export default defineConfig({
  testDir: "../../e2e-r3",
  outputDir: "../../node_modules/.cache/r3-review-tests",
  workers: 1,
  retries: 0,
  reporter: "list",
  use: { browserName: "chromium", headless: true,
    launchOptions: process.env.PLAYWRIGHT_EXECUTABLE_PATH ? { executablePath: process.env.PLAYWRIGHT_EXECUTABLE_PATH } : {},
  },
})
