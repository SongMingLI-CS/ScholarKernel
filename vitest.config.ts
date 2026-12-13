import path from "node:path"
import { defineConfig } from "vitest/config"

export default defineConfig({
  test: {
    environment: "node",
    include: ["src/**/*.test.ts", "src/**/*.test.tsx"],
    globals: false,
    // Integration files share a PostgreSQL instance. Bound concurrent connection pools.
    ...(process.env.SCHOLAR_TEST_JOB_DB === "1" ? { maxWorkers: 4, minWorkers: 1 } : {}),
    clearMocks: true,
    restoreMocks: true,
  },
  resolve: {
    alias: {
      "@": path.resolve(__dirname, "./src"),
    },
  },
})
