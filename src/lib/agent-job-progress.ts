import type { JobEventPayloads } from "@/lib/agent-job-protocol"

type Delta = JobEventPayloads["stream_delta"] | { streamPatch: JobEventPayloads["node_patch"] }

function merge(previous: Delta, next: Delta): Delta | null {
  if ("directDelta" in previous && "directDelta" in next) {
    return { directDelta: previous.directDelta + next.directDelta }
  }
  if ("streamPatch" in previous && "streamPatch" in next && previous.streamPatch.nodeId === next.streamPatch.nodeId) {
    return next
  }
  if ("progress" in previous && "progress" in next &&
    previous.progress.nodeId === next.progress.nodeId && previous.progress.streamId === next.progress.streamId) {
    const delta = (previous.progress.delta ?? "") + (next.progress.delta ?? "")
    return { progress: { ...next.progress, delta: delta || undefined } }
  }
  return null
}

export function createDeltaBuffer(emit: (value: Delta) => void) {
  let buffer: Delta | undefined
  let timer: ReturnType<typeof setTimeout> | undefined

  function flush() {
    clearTimeout(timer)
    timer = undefined
    const next = buffer
    buffer = undefined
    if (next) emit(next)
  }

  return {
    push(next: Delta) {
      if (buffer) {
        const combined = merge(buffer, next)
        if (combined) { buffer = combined; return }
        flush()
      }
      buffer = next
      timer = setTimeout(flush, 100)
    },
    flush,
  }
}

export function createJobMonitor(poll: () => Promise<boolean>, active: AbortController) {
  let polling = false
  let failures = 0
  let stopped = false
  const timer = setInterval(() => {
    if (polling || active.signal.aborted) return
    polling = true
    void poll().then((stillRunning) => {
      failures = 0
      if (!stopped && !stillRunning) active.abort()
    }).catch(() => {
      if (stopped) return
      if (++failures === 3) {
        console.error("[agent job] state polling failed three times")
        active.abort()
      }
    }).finally(() => { polling = false })
  }, 500)
  return () => { stopped = true; clearInterval(timer) }
}
