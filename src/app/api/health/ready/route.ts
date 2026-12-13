import { traced } from "@/lib/trace"
import Redis from "ioredis"
import { assertRuntimeRole, enforceRuntimeRoles } from "@/lib/ops/runtime-role"
import { prisma } from "@/lib/prisma"

export const runtime = "nodejs"

export async function GET() {
  return traced("web.ready", {}, () => handle())
}

async function handle() {
  if (process.env.SK_DRAINING) return new Response(null, { status: 503 })
  let redis: Redis | undefined
  let timer: ReturnType<typeof setTimeout> | undefined
  let ready = false
  try {
    if (process.env.REDIS_URL) {
      redis = new Redis(process.env.REDIS_URL, {
        lazyConnect: true, connectTimeout: 1500, commandTimeout: 1500,
        maxRetriesPerRequest: 0, retryStrategy: () => null,
      })
      redis.on("error", () => { /* The probe reports dependency failures via HTTP 503. */ })
    }
    const timeout = new Promise<false>(resolve => { timer = setTimeout(() => resolve(false), 2000) })
    const sql = enforceRuntimeRoles() ? assertRuntimeRole("web") : prisma.$queryRaw`SELECT 1`
    const checks = Promise.all([sql, redis?.ping()]).then(([, pong]) => !redis || pong === "PONG")
    ready = await Promise.race([checks, timeout])
  } catch {
    ready = false
  } finally {
    clearTimeout(timer)
    redis?.disconnect()
  }
  return Response.json({ status: ready ? "ready" : "unavailable" }, {
    status: ready ? 200 : 503, headers: { "Cache-Control": "no-store" },
  })
}
