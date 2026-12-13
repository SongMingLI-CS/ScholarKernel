import "dotenv/config"
import { closePrisma } from "@/lib/prisma"
import { createCollaborationServer } from "./server"

const server = createCollaborationServer({ port: Number(process.env.COLLAB_PORT || 1234) })

async function shutdown() {
  await server.destroy()
  await closePrisma()
}
process.once("SIGTERM", shutdown)
process.once("SIGINT", shutdown)
void server.listen()
