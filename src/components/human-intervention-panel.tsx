"use client"

import { useCallback, useEffect, useRef, useState } from "react"
import { WorkspaceDialog } from "@/components/workspace-dialog"
import { Button } from "@/components/ui/button"
import { appPath } from "@/lib/app-path"
import { MAX_WORKFLOW_INSTRUCTION_CHARS } from "@/lib/agent/workflow-node-guard"
import { retryAfterMs } from "@/lib/retry-after"
import { useT } from "@/lib/locales"
import { useAgentStore } from "@/store/useAgentStore"

type Pending = ReturnType<typeof useAgentStore.getState>["intervention"]

// The graph is scaled, clipped and may not be mounted. Keep a single, unscaled
// decision surface in the workspace, independent of the selected phone tab.
export function HumanInterventionPanel() {
  const pending = useAgentStore(s => s.intervention)
  const { jobId, sessionId, pendingNodeId, approvalId, attempt } = pending
  if (!sessionId || !pendingNodeId) return null
  return <Question key={JSON.stringify([jobId, sessionId, pendingNodeId, approvalId, attempt])} pending={pending} />
}

function Question({ pending }: { pending: Pending }) {
  const { jobId, sessionId, approvalId, attempt, pendingNodeId: nodeId, reason } = pending
  const zh = useAgentStore(s => s.settings.lang === "zh")
  const t = useT()
  const [open, setOpen] = useState(false)
  const [instruction, setInstruction] = useState("")
  const [submitting, setSubmitting] = useState(false)
  const [status, setStatus] = useState<"checking" | "unknown" | "verified">(jobId ? "checking" : "verified")
  const [validUntil, setValidUntil] = useState<number | null>(null)
  const [uncertain, setUncertain] = useState(false)
  const sending = useRef(false)
  const query = useRef<AbortController | null>(null)
  const retryAt = useRef(0)
  const current = useCallback(() => useAgentStore.getState().intervention === pending, [pending])
  const { setInterventionPending, clearInterventionPending, setWorkflowNodes, pushToast } = useAgentStore(s => s.actions)

  const check = useCallback(async () => {
    if (!jobId || !current()) return false
    if (retryAt.current > Date.now()) {
      setStatus("unknown")
      return false
    }
    query.current?.abort()
    const started = Date.now()
    const controller = new AbortController()
    query.current = controller
    setStatus("checking")
    try {
      const res = await fetch(appPath("/api/agent/intervention?sessionId=" + encodeURIComponent(jobId)), {
        cache: "no-store", signal: AbortSignal.any([controller.signal, AbortSignal.timeout(12_000)]),
      })
      if (!res.ok) {
        retryAt.current = Date.now() + (retryAfterMs(res.headers) ?? 0)
        throw new Error("ApprovalUnavailable")
      }
      const data = await res.json()
      if (!current() || controller.signal.aborted) return false
      if (data?.pending === false) { clearInterventionPending(); return false }
      if (data?.pending !== true || typeof data.approvalId !== "string" || !data.approvalId ||
          !Number.isSafeInteger(data.attempt) || data.attempt < 1 ||
          typeof data.nodeId !== "string" || !data.nodeId || typeof data.reason !== "string") {
        throw new Error("InvalidApproval")
      }
      // A replay may belong to a previous round. Never carry a redirect text
      // or a click over to the new question. Require a fresh explicit action.
      if (data.approvalId !== approvalId || data.attempt !== attempt || data.nodeId !== nodeId ||
          data.reason !== reason || sessionId !== jobId) {
        setInstruction("")
        setOpen(false)
        setInterventionPending({ jobId, sessionId: jobId, nodeId: data.nodeId, reason: data.reason,
          approvalId: data.approvalId, attempt: data.attempt })
        return false
      }
      // The server checks again under the job lock. A timer is only for
      // withdrawing stale controls while this tab stays open.
      const checked = Number.isFinite(data.checkedAt) ? data.checkedAt : started
      const until = started + (data.expiresAt - checked)
      if (!Number.isSafeInteger(data.expiresAt) || !Number.isSafeInteger(until) || until <= Date.now()) {
        throw new Error("ExpiredApproval")
      }
      setValidUntil(until)
      setStatus("verified")
      return true
    } catch {
      if (current() && !controller.signal.aborted) setStatus("unknown")
      return false
    }
  }, [approvalId, attempt, clearInterventionPending, current, jobId, nodeId, reason, sessionId, setInterventionPending])

  useEffect(() => {
    if (!jobId) return
    const recheck = () => { if (!sending.current) void check() }
    recheck()
    window.addEventListener("online", recheck)
    window.addEventListener("focus", recheck)
    return () => {
      window.removeEventListener("online", recheck)
      window.removeEventListener("focus", recheck)
      query.current?.abort()
    }
  }, [jobId, check])

  useEffect(() => {
    if (!jobId || status !== "verified" || validUntil === null || submitting) return
    // setTimeout wraps after about 24.8 days. Rechecking early is harmless.
    const timer = window.setTimeout(() => {
      if (!sending.current && current()) void check()
    }, Math.max(0, Math.min(validUntil - Date.now(), 2_147_483_647)))
    return () => window.clearTimeout(timer)
  }, [check, current, jobId, status, submitting, validUntil])

  async function submit(action: "approve" | "redirect") {
    if (sending.current || !current() || !sessionId || !nodeId || status !== "verified") return
    if (action === "redirect" && !instruction.trim()) return
    sending.current = true
    setSubmitting(true)
    try {
      if (!jobId) {
        const { resolveHumanInterventionSession, getPendingIntervention } = await import("@/lib/agent/human-intervention-gate")
        if (!current() || getPendingIntervention(sessionId)?.nodeId !== nodeId) return
        const result = resolveHumanInterventionSession(sessionId, action === "approve"
          ? { action } : { action, instruction: instruction.trim() })
        if (!result.ok) throw new Error("InterventionFailed")
        clearInterventionPending()
        return
      }

      if (!approvalId || !attempt || !await check() || !current()) return
      const response = await fetch(appPath("/api/agent/intervention"), {
        method: "POST", headers: { "Content-Type": "application/json" },
        signal: AbortSignal.timeout(15_000),
        body: JSON.stringify({
          sessionId, jobId, nodeId, approvalId, attempt, action,
          instruction: action === "redirect" ? instruction.trim() : undefined,
        }),
      })
      if (!current()) return
      if (!response.ok) {
        retryAt.current = Date.now() + (retryAfterMs(response.headers) ?? 0)
        throw new Error("InterventionUnconfirmed")
      }
      const data = await response.json()
      if (!current()) return
      if (data?.ok !== true) throw new Error("InterventionUnconfirmed")
      if (data.prunedNodes?.length) setWorkflowNodes(data.prunedNodes)
      clearInterventionPending()
    } catch {
      if (!current()) return
      if (jobId) {
        // Lost responses can represent an accepted decision. Only reread.
        setUncertain(true)
        setOpen(false)
        await check()
      } else pushToast({ messageKey: "intervention.failed", variant: "error", ttlMs: 6200 })
    } finally {
      sending.current = false
      setSubmitting(false)
    }
  }

  const disabled = submitting || status !== "verified"
  const title = t("intervention.panelTitle")
  const dismiss = () => setOpen(false)
  return (
    <div className="flex shrink-0 items-center justify-center gap-2 border-b border-amber-500/40 bg-amber-500/10 px-2 text-sm">
      <Button className="h-11" variant="ghost" aria-haspopup="dialog" disabled={submitting}
        onClick={() => { setOpen(true); if (jobId) void check() }}>
        {zh ? "查看待审批" : "Review pending"}
        {attempt && (zh ? ` · 第 ${attempt} 轮` : ` · Attempt ${attempt}`)}
      </Button>
      {open && <WorkspaceDialog label={title} onDismiss={dismiss}
        className="m-auto max-h-[92dvh] w-[min(94vw,32rem)] overflow-auto overscroll-contain rounded-lg border bg-background p-0 text-foreground shadow-xl backdrop:bg-black/60">
        <div className="space-y-3 px-4 pb-4 [overflow-wrap:anywhere]">
          <header className="sticky top-0 flex items-center justify-between gap-2 border-b bg-background py-1">
            <strong>{title}</strong>
            <Button variant="outline" className="h-11" onClick={dismiss}>{zh ? "关闭" : "Close"}</Button>
          </header>
          <p>{reason}</p>
          {uncertain && <p role="alert">{zh ? "未收到决定回执，请核对后再操作。" : "No receipt. Check the current question before deciding."}</p>}
          {status === "checking" && <p role="status">{zh ? "核对当前审批状态中…" : "Checking the current question…"}</p>}
          {status === "unknown" && <Button className="h-11" variant="outline" onClick={() => void check()}>
            {zh ? "未能确认，重新核对" : "Unverified, check again"}
          </Button>}
          <label className="block space-y-1">
            <span>{zh ? "修正指令（重定向时必填）" : "Instructions (required for redirect)"}</span>
            <textarea value={instruction} onChange={e => setInstruction(e.target.value)}
              maxLength={MAX_WORKFLOW_INSTRUCTION_CHARS} placeholder={t("intervention.placeholder")} rows={3}
              className="w-full rounded border bg-background p-2 text-base" disabled={disabled} />
          </label>
          <div className="grid gap-2">
            <Button className="min-h-11" variant="outline" disabled={disabled || !instruction.trim()} onClick={() => void submit("redirect")}>
              {t("intervention.redirect")}
            </Button>
            <Button className="min-h-11" disabled={disabled} onClick={() => void submit("approve")}>
              {t("intervention.approve")}
            </Button>
          </div>
        </div>
      </WorkspaceDialog>}
    </div>
  )
}
