import type { NextConfig } from "next";

const nextConfig: NextConfig = {
  // Keep the Next dev badge off the actual narrow-screen controls during browser tests.
  ...(process.env.SCHOLAR_TEST_JOB_BROWSER === "1" || process.env.SCHOLAR_TEST_HOSTED === "1" ? { devIndicators: false as const } : {}),
  output: "standalone",
  basePath: process.env.NEXT_PUBLIC_BASE_PATH || "",
  serverExternalPackages: [
    "@opentelemetry/sdk-node", "@opentelemetry/sdk-metrics", "@opentelemetry/resources",
    "@opentelemetry/exporter-trace-otlp-http", "@opentelemetry/exporter-metrics-otlp-http",
    "bullmq", "ioredis",
  ],
  experimental: { cpus: 1 },
  // LLM/search proxy: use Route Handler at src/app/api/proxy/[provider]/[...path]/route.ts
  // (auth + rate limit). Do not re-add transparent rewrites here.
};

export default nextConfig;
