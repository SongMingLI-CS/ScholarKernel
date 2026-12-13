import { createHash } from "node:crypto"
import { Client } from "pg"

export function hintKey(scope: "u" | "d", id: string) {
  return scope + ":" + createHash("sha256").update(id).digest("hex")
}

/**
 * LISTEN requires a dedicated session, never a checkout from Prisma's pool.
 * This channel is only a wake-up hint. It does not grant access or carry state.
 * Polling continues when disconnected and through every reconnect attempt.
 */
export function collaborationNotifications(
  refresh: (hint: string) => void,
  createClient = () => new Client({
    connectionString: process.env.DATABASE_URL, application_name: "sk-collaboration",
    connectionTimeoutMillis: 1500, query_timeout: 1500, keepAlive: true,
  }),
) {
  let active: Client | undefined
  let retry: ReturnType<typeof setTimeout> | undefined
  let stopped = false
  async function connect() {
    if (stopped || active) return
    const client = createClient()
    active = client
    const disconnected = () => {
      if (active !== client || stopped) return
      active = undefined
      void client.end().catch(() => undefined)
      console.warn("[collaboration] notifications offline; using reconciliation")
      refresh("all")
      retry = setTimeout(() => void connect(), 5000)
      retry.unref()
    }
    client.on("error", disconnected)
    client.on("end", disconnected)
    client.on("notification", ({ channel, payload }) => {
      if (active === client && channel === "sk_collab_change" && payload &&
          /^(all|[du]:[a-f0-9]{64})$/.test(payload)) refresh(payload)
    })
    try {
      await client.connect()
      await client.query("LISTEN sk_collab_change")
      if (active === client) refresh("all")
    } catch {
      disconnected()
    }
  }
  return {
    connect,
    async close() {
      stopped = true
      clearTimeout(retry)
      const client = active
      active = undefined
      await client?.end().catch(() => undefined)
    },
  }
}
