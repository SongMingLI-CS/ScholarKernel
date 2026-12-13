import "dotenv/config"
import { assertRuntimeRole } from "@/lib/ops/runtime-role"
import { closePrisma } from "@/lib/prisma"
import { createCollaborationServer } from "./server"

async function main() {
  await assertRuntimeRole("collaboration")
  const server = createCollaborationServer({ port: Number(process.env.COLLAB_PORT || 1234) })
  async function shutdown() {
    await server.destroy()
    await closePrisma()
  }
  process.once("SIGTERM", shutdown)
  process.once("SIGINT", shutdown)
  await server.listen()
}

main().catch(() => {
  console.error("[collaboration] startup failed; check database grants and listen configuration")
  process.exit(1)
})
