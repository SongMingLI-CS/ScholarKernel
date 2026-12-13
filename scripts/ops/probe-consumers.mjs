// Check a disposable local deployment only. A transport error or gateway 503
// is not evidence that the worker-specific endpoint detected the outage.
import { setTimeout as sleep } from "node:timers/promises"

const [expected, ...ports] = process.argv.slice(2)
const prefix = process.env.NEXT_PUBLIC_BASE_PATH || ""
if (!["ready", "unavailable"].includes(expected) || !ports.length || ports.length > 4 ||
    !ports.every(p => /^[1-9]\d{0,4}$/.test(p) && Number(p) <= 65535) ||
    (prefix && !/^(\/[A-Za-z0-9_-]+)+$/.test(prefix))) {
  throw new Error("Expected ready|unavailable and one to four loopback ports")
}

async function matches(port, route, status) {
  try {
    const response = await fetch(`http://127.0.0.1:${port}${prefix}/api/health/${route}`, {
      redirect: "error", signal: AbortSignal.timeout(2500),
    })
    return response.status === (status === "ready" ? 200 : 503) &&
      (await response.json()).status === status
  } catch {
    return false
  }
}

const deadline = Date.now() + 45_000
for (;;) {
  const checks = await Promise.all(ports.flatMap(port => [
    matches(port, "ready", "ready"),
    matches(port, "worker", expected),
  ]))
  if (checks.every(Boolean)) break
  if (Date.now() >= deadline) throw new Error("Web readiness or consumer health did not converge")
  await sleep(1000)
}
console.log(`Web nodes: ${ports.length}; ready=ready, worker=${expected}`)
