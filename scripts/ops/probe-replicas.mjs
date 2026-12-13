// Deliberately accepts loopback ports only. Never follow a redirect to a real upstream.
import { performance } from "node:perf_hooks"

const args = process.argv.slice(2)
const base = process.env.NEXT_PUBLIC_BASE_PATH || ""
if (args.length < 1 || args.length > 4 || !args.every(v => /^[1-9]\d{0,4}$/.test(v) && Number(v) <= 65535) ||
    (base && !/^(\/[A-Za-z0-9_-]+)+$/.test(base))) {
  throw new Error("Expected one to four loopback ports and an optional base path.")
}

async function probe(port) {
  const endpoint = "http://127.0.0.1:" + port + base + "/api/health/ready"
  const timings = []
  async function hit() {
    const start = performance.now()
    const result = await fetch(endpoint, { redirect: "error", signal: AbortSignal.timeout(4500) })
    if (!result.ok || (await result.json()).status !== "ready") throw new Error("Readiness failed")
    return performance.now() - start
  }
  await hit()
  await Promise.all(Array.from({ length: 4 }, async () => {
    for (let i = 0; i < 10; i++) timings.push(await hit())
  }))
  timings.sort((a, b) => a - b)
  const p95 = timings[Math.ceil(0.95 * timings.length) - 1]
  console.log(JSON.stringify({ port: Number(port), route: "ready", samples: timings.length, p95Ms: Math.round(p95) }))
}

await Promise.all(args.map(probe))
