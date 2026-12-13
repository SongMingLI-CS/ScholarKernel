import { readFileSync } from "node:fs"

function validate({ services }) {
  const expected = {
    migrate: ["scholarkernel", "migrator"], worker: ["sk_worker", "worker"], maintenance: ["sk_worker", "worker"],
    collaboration: ["sk_web", "worker"], "scholarkernel-web": ["sk_web", "runner"],
  }
  const buildArgs = services.migrate.build.args
  const images = ["scholarkernel-db", "redis"]
  for (const service of images) {
    if (!/@sha256:[0-9a-f]{64}$/.test(services[service].image) || !services[service].healthcheck?.test) {
      throw new Error()
    }
  }
  if (Object.keys(services).length !== images.length + Object.keys(expected).length) throw new Error()
  for (const [name, [role, target]] of Object.entries(expected)) {
    const service = services[name]
    const env = service.environment || {}
    const runtime = name !== "migrate"
    const db = new URL(env.DATABASE_URL)
    if (db.username !== role || db.hostname !== "scholarkernel-db" || db.pathname !== "/scholarkernel" ||
        env.POSTGRES_PASSWORD || env.DIRECT_URL || env.WORKER_DATABASE_URL || env.MIGRATION_DATABASE_URL ||
        service.build?.target !== target || !service.cap_drop?.includes("ALL") ||
        !service.security_opt?.includes("no-new-privileges:true") ||
        !buildArgs.SK_RELEASE_REVISION || !buildArgs.SK_RELEASE_ID ||
        JSON.stringify(service.build.args) !== JSON.stringify(buildArgs)) throw new Error()
    if (runtime) {
      if (env.NODE_ENV !== "production" || env.REDIS_URL !== "redis://redis:6379" || !service.read_only ||
          service.depends_on?.migrate?.condition !== "service_completed_successfully" ||
          service.depends_on?.redis?.condition !== "service_healthy") throw new Error()
    } else if (Object.keys(env).length !== 1 || service.restart !== "no" ||
        service.depends_on?.["scholarkernel-db"]?.condition !== "service_healthy") throw new Error()
  }
  for (const [name, service] of Object.entries(services)) {
    if (service.privileged || service.network_mode === "host" || service.cap_add?.length ||
        service.volumes?.some(vol => vol.type !== "volume") || service.devices?.length) throw new Error()
    for (const port of service.ports || []) {
      if (port.host_ip !== "127.0.0.1" || !["collaboration", "scholarkernel-web"].includes(name)) throw new Error()
    }
  }
  if (services["scholarkernel-web"].ports?.length !== 1 || services["scholarkernel-web"].ports[0].published ||
      !services.worker.healthcheck?.test?.includes("--self") ||
      !services.maintenance.healthcheck?.disable || !services.collaboration.healthcheck?.disable) throw new Error()
}

try {
  validate(JSON.parse(readFileSync(0, "utf8")))
  console.log("Compose rehearsal: runtime separation, pinned services, least privilege, startup order and loopback ports verified.")
} catch {
  console.error("Invalid rehearsal configuration. Check images, grants, health dependencies and isolated ports.")
  process.exitCode = 1
}
