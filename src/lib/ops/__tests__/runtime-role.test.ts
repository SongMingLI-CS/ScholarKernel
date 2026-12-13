import { afterEach, expect, it, vi } from "vitest"
import { assertRuntimeRole, enforceRuntimeRoles } from "../runtime-role"

const query = vi.hoisted(() => vi.fn())
vi.mock("../../prisma", () => ({ prisma: { $queryRaw: query } }))

afterEach(() => { vi.unstubAllEnvs(); vi.clearAllMocks() })

function production() {
  vi.stubEnv("NODE_ENV", "production")
  vi.stubEnv("SK_REQUIRE_SPLIT_ROLES", "0")
  vi.stubEnv("DATABASE_URL", "postgresql://runtime@localhost/fixture")
  vi.stubEnv("REDIS_URL", "redis://localhost")
  for (const key of ["DIRECT_URL", "MIGRATION_DATABASE_URL", "WORKER_DATABASE_URL", "POSTGRES_PASSWORD", "AGENT_INLINE_EXECUTION"]) {
    vi.stubEnv(key, "")
  }
}

it("allows local development but cannot opt out of role checks in production", async () => {
  vi.stubEnv("NODE_ENV", "development")
  vi.stubEnv("SK_REQUIRE_SPLIT_ROLES", "0")
  await assertRuntimeRole("web")
  expect(query).not.toHaveBeenCalled()
  vi.stubEnv("SK_REQUIRE_SPLIT_ROLES", "1")
  expect(enforceRuntimeRoles()).toBe(true)
  production()
  query.mockResolvedValue([{ allowed: true }])
  for (const role of ["web", "worker", "maintenance", "collaboration"] as const) await assertRuntimeRole(role)
  expect(query.mock.calls.map(([, role]) => role)).toEqual(["web", "worker", "worker", "web"])
})

it.each(["DIRECT_URL", "MIGRATION_DATABASE_URL", "WORKER_DATABASE_URL", "POSTGRES_PASSWORD"])(
  "refuses misrouted %s before connecting", async key => {
    production()
    vi.stubEnv(key, "sensitive")
    await expect(assertRuntimeRole("worker")).rejects.toThrow("split roles")
    expect(query).not.toHaveBeenCalled()
  }
)

it("fails closed on missing grants, DB errors, absent Redis and inline execution without exposing connection details", async () => {
  production()
  query.mockResolvedValueOnce([]).mockRejectedValueOnce(new Error("sensitive"))
  for (const role of ["worker", "web"] as const) {
    await expect(assertRuntimeRole(role)).rejects.toThrow(/^Unsafe or unavailable \w+ database configuration; check split roles and grants$/)
  }
  vi.stubEnv("AGENT_INLINE_EXECUTION", "1")
  await expect(assertRuntimeRole("web")).rejects.toThrow("split roles")
  vi.stubEnv("AGENT_INLINE_EXECUTION", "")
  vi.stubEnv("REDIS_URL", "")
  await expect(assertRuntimeRole("web")).rejects.toThrow("split roles")
  expect(query).toHaveBeenCalledTimes(2)
})
