import { readFileSync } from "node:fs"

const { services } = JSON.parse(readFileSync(0, "utf8"))
const expected = { migrate: "scholarkernel", worker: "sk_worker", maintenance: "sk_worker",
  collaboration: "sk_web", "scholarkernel-web": "sk_web" }
for (const [service, role] of Object.entries(expected)) {
  const env = services[service]?.environment || {}
  if ((service !== "migrate" && env.NODE_ENV !== "production") ||
      new URL(env.DATABASE_URL).username !== role || env.POSTGRES_PASSWORD ||
      env.DIRECT_URL || env.WORKER_DATABASE_URL || env.MIGRATION_DATABASE_URL) {
    throw new Error("Role assignment mismatch: " + service)
  }
}
for (const [name, service] of Object.entries(services)) {
  for (const port of service.ports || []) {
    if (port.host_ip !== "127.0.0.1" || !["collaboration", "scholarkernel-web"].includes(name)) {
      throw new Error("Unexpected published port: " + name)
    }
  }
}
if (services["scholarkernel-web"].ports?.length !== 1 || services["scholarkernel-web"].ports[0].published) {
  throw new Error("Web rehearsal replicas need a dynamic port")
}
if (!services.worker.healthcheck?.test?.includes("--self") ||
    !services.maintenance.healthcheck?.disable || !services.collaboration.healthcheck?.disable) {
  throw new Error("Worker readiness must probe the local process only")
}
console.log("Compose rehearsal: unprivileged runtime DSNs, isolated migration DSN and loopback ports verified.")
