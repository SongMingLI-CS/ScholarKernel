import { expect, it } from "vitest"
import { checkDeployment } from "../preflight"

const valid = {
  DATABASE_URL: "postgresql://web@example.invalid/rehearsal",
  WORKER_DATABASE_URL: "postgresql://worker@example.invalid/rehearsal",
  MIGRATION_DATABASE_URL: "postgresql://owner@example.invalid/rehearsal",
  REDIS_URL: "redis://queue:6379", AUTH_SINGLE_USER: "0",
  AUTH_SECRET: "s".repeat(40), ENCRYPTION_SECRET: "e".repeat(40),
  TRUSTED_PROXY_HOPS: "0", NEXT_PUBLIC_BASE_PATH: "/scholar",
}

it("accepts a split-role deployment and requires an explicit trusted proxy boundary", () => {
  expect(checkDeployment(valid)).toEqual([])
  expect(checkDeployment({ ...valid, TRUSTED_PROXY_HOPS: "2" })).toContain("SK_PROXY_REWRITES_FORWARDED")
  expect(checkDeployment({ ...valid, TRUSTED_PROXY_HOPS: "2", SK_PROXY_REWRITES_FORWARDED: "1" })).toEqual([])
})

it("never prints submitted credentials or accepts owner reuse, malformed limits or misleading secret rotation", () => {
  const issues = checkDeployment({
    ...valid, DATABASE_URL: "postgresql://owner:private-value@example.invalid/rehearsal",
    ENCRYPTION_SECRET: valid.AUTH_SECRET, ENCRYPTION_PREVIOUS_KEYS: '{"v1":"something"}',
    TRUSTED_PROXY_HOPS: "33", DATABASE_POOL_MAX: "0", REGISTER_RATE_LIMIT_PER_MIN: "1.5",
    AGENT_WORKER_CONCURRENCY: "129", AGENT_INLINE_EXECUTION: "1", NEXT_PUBLIC_BASE_PATH: "//host",
  })
  expect(issues).toEqual(expect.arrayContaining(["DATABASE_ROLES", "ENCRYPTION_SECRET", "ENCRYPTION_PREVIOUS_KEYS",
    "TRUSTED_PROXY_HOPS", "DATABASE_POOL_MAX", "REGISTER_RATE_LIMIT_PER_MIN", "AGENT_WORKER_CONCURRENCY",
    "AGENT_INLINE_EXECUTION", "NEXT_PUBLIC_BASE_PATH"]))
  expect(JSON.stringify(issues)).not.toContain("private-value")
})

it("rejects anonymous production, bad URLs and conflicting encryption/session secrets", () => {
  const issues = checkDeployment({ ...valid, AUTH_SINGLE_USER: undefined, REDIS_URL: "https://wrong.invalid",
    MIGRATION_DATABASE_URL: "not-a-connection", AUTH_SESSION_SECRET: valid.ENCRYPTION_SECRET })
  expect(issues).toEqual(expect.arrayContaining(["AUTH_MODE", "REDIS_URL", "MIGRATION_DATABASE_URL", "AUTH_SESSION_SECRET"]))
})
