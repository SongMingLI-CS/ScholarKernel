import { enforceRateLimit } from "@/lib/rate-limit"
import { resolveUserIdFromRequest } from "@/lib/auth-user"
import { getStreamJobForUser, getStreamJobStatus, readJobEvents } from "@/lib/agent-job-store"
import { isTerminalJobEvent, isTerminalJobStatus, type JobEvent } from "@/lib/agent-job-protocol"
import { jobEventBus } from "@/lib/job-event-bus"
import { jsonError } from "@/lib/api-utils"

export const runtime = "nodejs"
export const maxDuration = 300

type Context = { params: Promise<{ id: string }> }
const heartbeatInterval = 15_000
const pollInterval = 350

function contiguousPrefix(events: JobEvent[], after: number) {
  const end = events.findIndex((event, index) => event.seq !== after + index + 1)
  return end < 0 ? events : events.slice(0, end)
}

export async function GET(req: Request, { params }: Context) {
  const userId = await resolveUserIdFromRequest(req)
  if (!userId) return jsonError("Unauthorized", 401)
  const limited = await enforceRateLimit(req, "agent", { userId })
  if (limited) return limited
  const { id } = await params
  let job = await getStreamJobForUser(id, userId)
  if (!job) return jsonError("Not found", 404)

  const header = req.headers.get("Last-Event-ID") ?? "0"
  if (!/^\d{1,10}$/.test(header) || Number(header) > 2_147_483_647) return jsonError("Invalid Last-Event-ID", 400)
  const startAfter = job.attemptStartSequence ?? 0
  let seq = Math.max(Number(header), startAfter)
  // A progress event can commit between the first SELECT and opening the stream.
  if (seq > job.eventSequence) {
    job = await getStreamJobStatus(id, userId)
    if (!job || seq > job.eventSequence) return jsonError("Last-Event-ID exceeds the job sequence", 400)
  }
  if (isTerminalJobStatus(job.status) && seq === job.eventSequence) return new Response(null, { status: 204 })

  const encoder = new TextEncoder()
  let events: JobEvent[] = []
  let closed = false
  let lastWrite = Date.now()
  let timer: ReturnType<typeof setTimeout> | undefined
  let wake: (() => void) | undefined
  const stop = () => {
    closed = true
    clearTimeout(timer)
    wake?.()
    req.signal.removeEventListener("abort", stop)
  }
  req.signal.addEventListener("abort", stop, { once: true })
  if (req.signal.aborted) stop()
  const bus = jobEventBus()

  const stream = new ReadableStream<Uint8Array>({
    async pull(controller) {
      try {
        while (!closed) {
          if (!events.length) {
            events = contiguousPrefix(await bus.read(id, seq), seq)
            if (!events.length) events = await readJobEvents(id, seq, userId)
          }
          if (closed) return
          const event = events.shift()
          if (event) {
            seq = event.seq
            controller.enqueue(encoder.encode(`id: ${event.id}\nevent: ${event.type}\ndata: ${JSON.stringify(event)}\n\n`))
            lastWrite = Date.now()
            if (isTerminalJobEvent(event)) {
              stop()
              controller.close()
            }
            return
          }

          const current = await getStreamJobStatus(id, userId)
          if (closed) return
          if (!current || (isTerminalJobStatus(current.status) && current.eventSequence <= seq)) {
            stop()
            controller.close()
            return
          }
          if (Date.now() - lastWrite >= heartbeatInterval) {
            const heartbeat: JobEvent = { id: String(seq), seq, type: "heartbeat", ts: new Date().toISOString(), payload: null }
            controller.enqueue(encoder.encode(`event: heartbeat\ndata: ${JSON.stringify(heartbeat)}\n\n`))
            lastWrite = Date.now()
            return
          }
          await new Promise<void>((resolve) => { wake = resolve; timer = setTimeout(resolve, pollInterval) })
        }
      } catch {
        if (!closed) {
          stop()
          console.error("[agent job stream] event read failed")
          controller.error(new Error("AgentJobStreamUnavailable"))
        }
      }
    },
    cancel: stop,
  })

  return new Response(stream, { headers: {
    "Content-Type": "text/event-stream; charset=utf-8",
    "Cache-Control": "no-cache, no-store, no-transform",
    "X-Accel-Buffering": "no",
    "X-Agent-Start-After": String(startAfter),
  } })
}
