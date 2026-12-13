import { traced } from "@/lib/trace"
import { readWorkerHealth } from "@/lib/ops/worker-health"

export const runtime = "nodejs"
export const dynamic = "force-dynamic"

export async function GET() {
  return traced("web.worker", {}, () => handle())
}

async function handle() {
  const { status } = process.env.SK_DRAINING ? { status: "unavailable" } : await readWorkerHealth()
  // Aggregate metrics are operator-only (ops:worker-health), never public.
  return Response.json({ status }, {
    status: status === "ready" ? 200 : 503, headers: { "Cache-Control": "no-store" },
  })
}
