import { randomUUID } from "node:crypto"
import { afterEach, expect, it, vi } from "vitest"
import { GET } from "@/app/api/health/worker/route"
import { isPublicPath } from "@/lib/middleware-auth"
import { publishWorkerHealth, readWorkerHealth, workerIdentity } from "../worker-health"

afterEach(() => vi.unstubAllEnvs())

it("keeps worker availability separate and reveals no identifiers, counts or connection errors", async () => {
  expect(isPublicPath("/api/health/worker")).toBe(true)
  expect(isPublicPath("/api/health/worker/details")).toBe(false)
  for (const url of ["", "redis://127.0.0.1:1", "invalid-config"]) {
    vi.stubEnv("REDIS_URL", url)
    const response = await GET()
    expect(response.status).toBe(503)
    expect(response.headers.get("Cache-Control")).toBe("no-store")
    expect(await response.json()).toEqual({ status: "unavailable" })
  }
})

it.runIf(process.env.SCHOLAR_TEST_REDIS_URL)("does not let a peer mask an unhealthy replica or expose a stale queue as ready", async () => {
  const url = process.env.SCHOLAR_TEST_REDIS_URL!
  vi.stubEnv("REDIS_URL", url)
  vi.stubEnv("SK_WORKER_HEALTH_NAMESPACE", randomUUID())
  vi.stubEnv("SK_WORKER_INSTANCE_ID", "")
  vi.stubEnv("SK_MAX_QUEUE_AGE_SECONDS", "10")
  const one = workerIdentity(11)
  const two = workerIdentity(22)
  const healthy = { agentSeconds: 0, documentSeconds: 3 }
  try {
    expect(await readWorkerHealth()).toEqual({ status: "unavailable" })
    await publishWorkerHealth(url, one, healthy)
    await publishWorkerHealth(url, two, healthy)
    expect(await readWorkerHealth()).toMatchObject({
      status: "ready", activeWorkers: 2, oldestAgentSeconds: 0, oldestDocumentSeconds: 3,
    })
    const publicResponse = await GET()
    expect(publicResponse.status).toBe(200)
    expect(await publicResponse.json()).toEqual({ status: "ready" })
    await publishWorkerHealth(url, two, null)
    expect(await readWorkerHealth(two)).toEqual({ status: "unavailable" })
    expect(await readWorkerHealth()).toMatchObject({ status: "ready", activeWorkers: 1 })
    for (const ages of [{ agentSeconds: 11, documentSeconds: 0 }, { agentSeconds: 0, documentSeconds: 11 }]) {
      await publishWorkerHealth(url, one, ages)
      expect(await readWorkerHealth()).toMatchObject({ status: "unavailable", overdue: true })
      expect((await GET()).status).toBe(503)
      expect(await readWorkerHealth(one)).toMatchObject({ status: "ready", overdue: true })
    }
    await publishWorkerHealth(url, one, healthy)
    expect((await GET()).status).toBe(200)
    vi.stubEnv("SK_DRAINING", "1")
    expect((await GET()).status).toBe(503)
  } finally {
    await publishWorkerHealth(url, one, null)
    await publishWorkerHealth(url, two, null)
  }
}, 15_000)
