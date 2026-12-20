"use client"

import { reservationFor, reservationText } from "@/lib/billing/reservation"
import { fetchConversation } from "@/lib/conversation-api"
import { prismaMessageToChat } from "@/lib/db-types"
import { isTerminalJobStatus } from "@/lib/agent-job-protocol"
import { jobFailureText } from "@/lib/agent-job-errors"
import { useCallback, useEffect, useRef, useState, type MutableRefObject } from "react"
import { appPath } from "@/lib/app-path"
import { useLibrary } from "@/store/library"
import { findConversationJobs, resumeBrowserJob, rememberSubmission, pendingSubmissions, receiptBatch, type TransportState, type ConversationJob } from "@/lib/agent-job-client"
import { admissionDisabled, AgentJobClientError, agentJobStreamPath, cancelBrowserJob, consumeAgentJob, submitBrowserJob } from "@/lib/agent-job-client"
import type { JobEvent, JobResult } from "@/lib/agent-job-protocol"
import type { AgentExecutorHooks } from "@/lib/agent/executor-types"
import { loadAgentExecutor } from "@/lib/agent-executor-loader"
import { buildChatHistoryForExecutor } from "@/lib/agent/llm-utils"
import { WorkflowPlanParseError, type ActiveProviderConfig } from "@/lib/agent/planner"
import { bubbleAfterPlanIntercept, patchAssistantOnCrash, randomChatId } from "@/lib/chat-bubble-utils"
import { findLastRegenerablePair } from "@/lib/conversation-utils"
import { dictionary } from "@/lib/locales"
import { isLikelyCorsBlocked } from "@/lib/network-errors"
import { formatUserFacingErrorMessage } from "@/lib/user-facing-errors"
import { formatReferencesContextBlock } from "@/lib/utils/citation-parser"
import { localTextIssue } from "@/lib/execution-capabilities"
import { buildTopologyForActiveProvider, conversationReady, selectChatProvider, selectReferences, useAgentStore } from "@/store/useAgentStore"

const jobKey = (conversationId: string) => `sk:active-agent-job:${conversationId}`

type RemoteRun = {
  afterSeq?: number
  jobId: string
  conversationId: string
  assistantId: string
  provider: ActiveProviderConfig
}
type Run = {
  requestNo: number
  runId: string
  assistantId: string
  conversationId: string | null
  provider: ActiveProviderConfig
  controller: AbortController
  timer: number
  local: boolean
  cancelRequested: boolean
  jobId?: string
}

type RemoteReceipt = Pick<RemoteRun, "jobId" | "assistantId" | "conversationId">
function loadRemoteRun(conversationId: string): RemoteReceipt | null {
  try {
    return JSON.parse(sessionStorage.getItem(jobKey(conversationId)) ?? "null") as RemoteReceipt | null
  } catch {
    return null
  }
}

function rememberRemoteRun(run: RemoteReceipt, remove = false) {
  try {
    if (!remove) sessionStorage.setItem(jobKey(run.conversationId), JSON.stringify({ jobId: run.jobId, assistantId: run.assistantId, conversationId: run.conversationId }))
    else if (loadRemoteRun(run.conversationId)?.jobId === run.jobId) sessionStorage.removeItem(jobKey(run.conversationId))
  } catch {
    // In-memory streaming still works when browsing storage is unavailable.
  }
}

async function requestRemoteCancellation(run: Run, jobId: string) {
  try {
    await cancelBrowserJob(jobId)
  } catch {
    run.cancelRequested = false
    useAgentStore.getState().actions.pushToast({ messageKey: "chat.stop.failed", variant: "error", ttlMs: 4500 })
  }
}

type Retry = { text: string; error: string; kind?: "replan" }

export type UseChatSendOptions = {
  input: string
  setInput: (v: string) => void
  lockToBottomOnce: () => void
  followBottomRef: MutableRefObject<boolean>
  setTopologyOpen: (v: boolean) => void
  maybeAutoTitle: (userText: string) => void
}

export function useChatSend({ input, setInput, lockToBottomOnce, followBottomRef, setTopologyOpen, maybeAutoTitle }: UseChatSendOptions) {
  const conversationId = useAgentStore(s => s.conversations.currentId)
  const requestNo = useAgentStore(s => s.conversations.requestNo)
  const loading = !useAgentStore(conversationReady)
  const [streaming, setStreaming] = useState(false)
  const [transport, setTransport] = useState<TransportState | null>(null)
  const [jobs, setJobs] = useState<ConversationJob[]>([])
  const [jobNotice, setJobNotice] = useState("")
  const recoverablePage = useRef(false)
  const [jobsCursor, setJobsCursor] = useState<string | null>(null)
  const [probe, setProbe] = useState<{ requestNo: number; assistantId: string }>()
  const lastProbe = useRef<{ requestNo: number; after?: string }>(undefined)
  const jobLookup = useRef({ sequence: 0, discovered: "" })
  const rateLimit = useRef(0)
  const [blockedUntil, setBlockedUntil] = useState(0)
  const block = useCallback((deadline: number) => {
    rateLimit.current = Math.max(rateLimit.current, deadline)
    setBlockedUntil(rateLimit.current)
  }, [])
  useEffect(() => {
    if (!blockedUntil) return
    let timer: ReturnType<typeof setTimeout>
    const check = () => {
      const left = blockedUntil - Date.now()
      if (left > 0) timer = setTimeout(check, Math.min(2_147_483_647, left))
      else if (rateLimit.current === blockedUntil) {
        rateLimit.current = 0
        setBlockedUntil(0)
      }
    }
    timer = setTimeout(check, 0)
    return () => clearTimeout(timer)
  }, [blockedUntil])
  const [retryState, setRetryState] = useState<Retry | null>(null)
  const [planHttpTerminalError, setPlanHttpTerminalError] = useState<string | null>(null)
  const active = useRef<Run | null>(null)
  const launching = useRef(false)
  const planRetryMessageRef = useRef<string | undefined>(undefined)
  const lastAssistantIdRef = useRef<string | null>(null)

  const finish = useCallback((run: Run, error?: string) => {
    window.clearInterval(run.timer)
    if (active.current !== run) return
    active.current = null
    const st = useAgentStore.getState()
    if (st.conversations.requestNo !== run.requestNo) {
      setStreaming(false)
      return
    }
    st.actions.finishInferenceStream({ runId: run.runId, now: performance.now(), ok: !error, error })
    st.actions.clearInterventionPending()
    st.actions.patchTopologyNodes({ edge: "done", route: "done", cloud: error ? "error" : "done", sink: error ? "error" : "done" })
    setStreaming(false)
    queueMicrotask(lockToBottomOnce)
  }, [lockToBottomOnce])

  const isCurrent = useCallback((run: Run) =>
    active.current === run && useAgentStore.getState().conversations.requestNo === run.requestNo &&
      conversationReady(useAgentStore.getState()) && useAgentStore.getState().conversations.currentId === run.conversationId && !run.controller.signal.aborted, [])

  const begin = useCallback((assistantId: string, convId: string | null, provider: ActiveProviderConfig, local: boolean) => {
    const st = useAgentStore.getState()
    const runId = randomChatId()
    const controller = new AbortController()
    const timer = window.setInterval(() => {
      useAgentStore.getState().actions.tickInferenceStream({ runId, now: performance.now(), charsDelta: 0, firstToken: false })
    }, 50)
    const run: Run = { requestNo: st.conversations.requestNo, runId, assistantId, conversationId: convId, provider, controller, timer, local, cancelRequested: false }
    active.current = run
    lastAssistantIdRef.current = assistantId
    st.actions.resetWorkflowPlanOutput()
    st.actions.setTopology(buildTopologyForActiveProvider(provider))
    st.actions.patchTopologyNodes({ edge: "done", route: "running", cloud: "idle", sink: "idle" })
    st.actions.startInferenceStream({ runId, assistantMessageId: assistantId, startedAt: performance.now(), ...provider })
    setPlanHttpTerminalError(null)
    setRetryState(null)
    setTransport(null)
    setStreaming(true)
    setTopologyOpen(true)
    return run
  }, [setTopologyOpen])

  const hooksFor = useCallback((run: Run) => {
    let textLength = 0
    const applyText = (text: string) => {
      if (!isCurrent(run)) return
      const st = useAgentStore.getState()
      const rendered = bubbleAfterPlanIntercept(text, st.settings.lang, false)
      st.actions.patchChatMessage(run.assistantId, { content: rendered }, run.local)
      st.actions.tickInferenceStream({ runId: run.runId, now: performance.now(),
        charsDelta: Math.max(0, rendered.length - textLength),
        firstToken: rendered.length > 0 && st.inference.streaming?.firstTokenAt == null })
      textLength = rendered.length
    }

    const hooks: AgentExecutorHooks = {
      onWorkflowPlanned: (nodes) => {
        if (isCurrent(run)) useAgentStore.getState().actions.setWorkflowNodes(
          nodes.map(n => ({ ...n, title: n.title ?? n.type, logs: n.logs ?? [] })),
        )
      },
      onNodePatch: (id, patch) => {
        if (!isCurrent(run)) return
        const st = useAgentStore.getState()
        const node = st.workflow.nodes.find(n => n.id === id)
        if (!node) return
        st.actions.patchWorkflowNode(id, { ...patch, status: patch.status ?? node.status })
        if (st.intervention.pendingNodeId === id && patch.status && patch.status !== "pending_approval") {
          st.actions.clearInterventionPending()
        }
        const output = patch.output ?? node.output
        if (node.type === "reasoning" && output && typeof output === "object" && "text" in output && typeof output.text === "string") {
          applyText(output.text)
        }
      },
      onNodeLog: (id, line) => { if (isCurrent(run)) useAgentStore.getState().actions.appendNodeLog(id, line) },
      onProgress: (payload) => { if (isCurrent(run)) useAgentStore.getState().actions.applyNodeProgress(payload) },
      onInterventionPending: (event) => {
        if (isCurrent(run)) useAgentStore.getState().actions.setInterventionPending({ ...event, jobId: run.jobId })
      },
      onWorkflowTopologyPruned: (nodes) => {
        if (!isCurrent(run)) return
        useAgentStore.getState().actions.clearInterventionPending()
        hooks.onWorkflowPlanned?.(nodes)
      },
      onPlanHttpError: (message) => { if (isCurrent(run)) setPlanHttpTerminalError(message) },
      onDirectChatStart: () => {
        if (!isCurrent(run)) return
        useAgentStore.getState().actions.patchActiveInferenceStream({ runId: run.runId, patch: { directChat: true } })
        setTopologyOpen(false)
      },
      onDirectChatStream: applyText,
      onStreamFlush: () => { textLength = 0 },
      onResearchResultsSynced: ({ sources }) => {
        if (isCurrent(run) && sources.length) useAgentStore.getState().actions.patchChatMessage(run.assistantId, { sources }, run.local)
      },
    }
    return hooks
  }, [isCurrent, setTopologyOpen])

  const showResult = useCallback((run: Run, result: JobResult) => {
    if (!isCurrent(run)) return
    const st = useAgentStore.getState()
    const content = result.document && result.displayContent !== undefined
      ? result.displayContent
      : bubbleAfterPlanIntercept(result.final, st.settings.lang, run.local)
    if (result.document && !st.canvas.manual && result.document.conversationId === run.conversationId) {
      useAgentStore.setState({ canvas: { activeDocument: result.document, canvasOpen: true, generatedVersion: result.document.version } })
    }
    st.actions.patchChatMessage(run.assistantId, { content, sources: result.sources, citation: result.citation, ...(result.document ? {
      canvas: { documentId: result.document.id, generatedVersion: result.document.version },
    } : {}) }, false)
  }, [isCurrent])

  const showError = useCallback((run: Run, error: unknown, rawText: string) => {
    if (!isCurrent(run)) return
    const st = useAgentStore.getState()
    const terminal = error instanceof AgentJobClientError ? error.event : undefined
    const en = st.settings.lang === "en"
    const message = terminal ? jobFailureText(terminal.message, en)
      : error instanceof AgentJobClientError && error.status === 429
        ? (en ? "Too many requests. Wait before retrying." : "请求过于频繁，请稍后重试。")
        : formatUserFacingErrorMessage(error, st.settings.lang)
    if (terminal?.code === "cancelled") {
      st.actions.patchChatMessage(run.assistantId, { content: terminal.displayContent ?? dictionary[st.settings.lang]["chat.stopped"] }, false)
      return "cancelled"
    }
    if (error instanceof AgentJobClientError && error.status === 401) {
      st.actions.pushToast({ messageKey: "session.heartbeat.expired", variant: "error", ttlMs: 6200 })
    }
    if (error instanceof WorkflowPlanParseError || terminal?.code === "replan") {
      if (rawText) setRetryState({ text: rawText, error: error instanceof WorkflowPlanParseError ? error.causeDetail ?? "" : "", kind: "replan" })
      st.actions.setWorkflowNodes([])
    }
    if (run.local) {
      if (isLikelyCorsBlocked(error)) st.actions.openCorsHelp({
        providerId: run.provider.providerId, baseUrl: run.provider.baseUrl, detail: message,
      })
      patchAssistantOnCrash(run.assistantId, error)
    } else {
      st.actions.patchChatMessage(run.assistantId, { content: terminal?.displayContent ?? message }, false)
    }
    return message
  }, [isCurrent])

  const subscribe = useCallback(async (run: Run, remote: RemoteRun, rawText = "") => {
    run.jobId = remote.jobId
    if (!isCurrent(run)) return
    const hooks = hooksFor(run)
    let directText = ""
    let errorMessage: string | undefined
    const onEvent = (event: JobEvent) => {
      if (!isCurrent(run)) return
      switch (event.type) {
        case "plan": hooks.onWorkflowPlanned?.(event.payload); break
        case "topology_pruned": hooks.onWorkflowTopologyPruned?.(event.payload); break
        case "node_patch": hooks.onNodePatch?.(event.payload.nodeId, event.payload.patch); break
        case "node_log": hooks.onNodeLog?.(event.payload.nodeId, event.payload.line); break
        case "intervention_pending": hooks.onInterventionPending?.(event.payload); break
        case "direct_start": directText = ""; hooks.onDirectChatStart?.(); break
        case "stream_flush": hooks.onStreamFlush?.({ reason: "pre-reasoning-stream" }); break
        case "plan_http_error": hooks.onPlanHttpError?.(event.payload.message); break
        case "sources": hooks.onResearchResultsSynced?.({ sources: event.payload, nodeId: "", citationsMarkdown: "" }); break
        case "stream_delta":
          if ("directDelta" in event.payload) {
            directText += event.payload.directDelta
            hooks.onDirectChatStream?.(directText)
          } else hooks.onProgress?.(event.payload.progress)
          break
        case "stream_complete":
          if ("progress" in event.payload) hooks.onProgress?.(event.payload.progress)
          break
      }
    }

    try {
      const result = await consumeAgentJob(agentJobStreamPath(remote.jobId), onEvent, run.controller.signal, {
        afterSeq: remote.afterSeq,
        onTransportState: state => {
          if (!isCurrent(run)) return
          setTransport(state)
          if (state.phase === "paused" && state.nextAt) block(state.nextAt)
        },
      })
      if (isCurrent(run)) setTransport(null)
      showResult(run, result)
      rememberRemoteRun(remote, true)
    } catch (error) {
      if (!isCurrent(run)) return
      if (error instanceof AgentJobClientError && (error.event || [403, 404].includes(error.status ?? 0))) {
        rememberRemoteRun(remote, true)
        setTransport(null)
        errorMessage = showError(run, error, rawText)
        if (error.event && error.event.code !== "cancelled") setJobNotice("任务已结束。请刷新列表核对能否续跑及相关费用。")
      } else {
        errorMessage = "TransportPaused"
        if (isCurrent(run)) {
          setTransport(old => old?.phase === "auth" || old?.phase === "paused" ? old :
            { phase: "paused", retries: 0, lastSeq: old?.lastSeq ?? 0 })
          setJobNotice("连接暂停，任务可能仍在运行。请从任务列表恢复。")
        }
      }
    } finally {
      finish(run, errorMessage)
    }
  }, [block, finish, hooksFor, isCurrent, showError, showResult])

  const reconnect = useCallback(async (job: ConversationJob, resume = false) => {
    if (!conversationId || active.current || launching.current || rateLimit.current > Date.now()) return
    const current = () => {
      const st = useAgentStore.getState()
      return st.conversations.requestNo === requestNo && st.conversations.loadedId === conversationId && conversationReady(st)
    }
    if (!current()) return
    if (resume) {
      const { hosted, settings } = useAgentStore.getState()
      if (!job.canResume) return
      if (hosted && !job.reservation) { setJobNotice("请刷新任务列表，核对新一轮的预留金额。"); return }
      if (!window.confirm(job.reservation ? reservationText(job.reservation, settings.lang)
        : "继续未完成步骤将重新预留额度，可能再次产生费用。继续吗？")) return
    }
    launching.current = true
    try {
      if (!resume && isTerminalJobStatus(job.status)) {
        const detail = await fetchConversation(conversationId)
        const message = detail.messages.find(m => m.id === job.assistantMessageId && m.role === "assistant")
        if (!current() || detail.id !== conversationId) return
        if (!message) throw new Error("MessageUnavailable")
        const st = useAgentStore.getState()
        const restored = prismaMessageToChat(message)
        if (st.chat.messages.some(m => m.id === message.id)) st.actions.patchChatMessage(message.id, restored, false)
        else st.actions.setChatMessages([...st.chat.messages, restored])
        setTransport(null)
        setJobNotice("已从会话中读取原任务的结果。")
        return
      }
      const accepted = resume ? await resumeBrowserJob(job.jobId, job.attempt, job.reservation) : job
      if (!current() || active.current) return
      const st = useAgentStore.getState()
      if (!st.chat.messages.some(m => m.id === job.assistantMessageId)) {
        st.actions.setChatMessages([...st.chat.messages, { id: job.assistantMessageId, role: "assistant", content: "" }])
      } else if (resume) st.actions.patchChatMessage(job.assistantMessageId, { content: "", sources: [], citation: undefined }, false)
      const remote = { jobId: job.jobId, assistantId: job.assistantMessageId, conversationId, provider: job.provider, afterSeq: accepted.afterSeq }
      rememberRemoteRun(remote)
      setJobNotice("")
      setJobs([])
      void subscribe(begin(remote.assistantId, conversationId, remote.provider, false), remote)
    } catch (error) {
      if (current() && error instanceof AgentJobClientError && error.retryAfterMs) block(Date.now() + error.retryAfterMs)
      if (current()) {
        if (error instanceof AgentJobClientError && (admissionDisabled(error) || error.message === "UnapprovedPrice")) {
          setJobNotice(jobFailureText(error.message, useAgentStore.getState().settings.lang === "en"))
        } else if (error instanceof AgentJobClientError && error.message === "EvidenceChanged") {
          setJobNotice(jobFailureText(error.message, useAgentStore.getState().settings.lang === "en"))
          setJobs(list => list.map(item => item.jobId === job.jobId ? { ...item, canResume: false } : item))
        } else if (error instanceof AgentJobClientError && error.status === 428) {
          setJobNotice("预留条件有变化，请刷新列表后再次核对。")
        } else if (error instanceof AgentJobClientError && error.status === 409) {
          setJobNotice("任务状态已经变化，请刷新后再确认。")
          setJobs(list => list.filter(item => item.jobId !== job.jobId))
        } else setJobNotice(error instanceof AgentJobClientError && error.status === 402 ? "额度不足，未续跑。" : "任务状态未确认，请刷新任务列表。")
      }
    } finally { launching.current = false }
  }, [begin, block, conversationId, requestNo, subscribe])

  const refreshJobs = useCallback(async (cursor?: string, auto = false, receipt?: string) => {
    if (!conversationId || loading || rateLimit.current > Date.now()) return
    const seq = ++jobLookup.current.sequence
    const current = () => jobLookup.current.sequence === seq && useAgentStore.getState().conversations.requestNo === requestNo
    try {
      const remote = loadRemoteRun(conversationId)
      const pending = new Set(pendingSubmissions(conversationId))
      if (receipt) pending.add(receipt)
      const signal = AbortSignal.timeout(15000)
      const recoverable = cursor ? recoverablePage.current : auto
      const { items, nextCursor } = await findConversationJobs(conversationId, signal, undefined, cursor, recoverable)
      if (!current()) return
      const targets = new Set([receipt, remote?.assistantId, ...pending].filter((id): id is string => !!id))
      if (!cursor) {
        const previous = lastProbe.current
        const batch = receiptBatch(targets, items.map(j => j.assistantMessageId),
          previous?.requestNo === requestNo ? previous.after : undefined, [receipt, remote?.assistantId])
        for (const id of batch.ids) {
          const found = (await findConversationJobs(conversationId, signal, id)).items[0]
          if (!current()) return
          if (found && found.assistantMessageId === id) items.push(found)
        }
        lastProbe.current = { requestNo, after: batch.after }
      }
      // The job list never carries chat content. Only restore messages from this authorized
      // conversation, without replaying old progress or replacing the user's current editor.
      const finished = items.filter(j => isTerminalJobStatus(j.status) && targets.has(j.assistantMessageId))
      if (finished.length) {
        const detail = await fetchConversation(conversationId)
        if (!current() || detail.id !== conversationId) return
        const st = useAgentStore.getState()
        for (const job of finished) {
          const message = detail.messages.find(m => m.id === job.assistantMessageId && m.role === "assistant")
          if (message && active.current?.assistantId !== message.id) st.actions.patchChatMessage(message.id, prismaMessageToChat(message), false)
        }
      }
      for (const job of items) {
        useAgentStore.getState().actions.resolveSubmittedDraft(conversationId, job.assistantMessageId, true)
        if (pending.delete(job.assistantMessageId)) rememberSubmission(conversationId, job.assistantMessageId, true)
        if (remote && job.jobId === remote.jobId && isTerminalJobStatus(job.status)) rememberRemoteRun(remote, true)
      }
      const running = items.filter(j => !isTerminalJobStatus(j.status))
      const known = running.filter(j => targets.has(j.assistantMessageId))
      recoverablePage.current = recoverable
      setJobs(recoverable ? items.filter(j => !["done", "cancelled"].includes(j.status)) : items)
      setJobsCursor(nextCursor)
      setJobNotice(pending.size ? "仍有未确认的提交，请稍后复查。重新提交可能重复计费。" :
        running.length ? "发现仍在处理的任务，可恢复连接查看进度，无需重新提交。" :
        finished.length ? "已从会话中读取原任务的结果。" : "")
      if (auto && !nextCursor && running.length === 1 && known.length === 1) await reconnect(known[0])
    } catch (e) {
      if (!current()) return
      if (e instanceof AgentJobClientError && e.retryAfterMs) block(Date.now() + e.retryAfterMs)
      setJobNotice("暂时无法查询原任务，请稍后重试。")
    }
  }, [block, conversationId, loading, reconnect, requestNo])

  useEffect(() => {
    const run = active.current
    if (run && (run.conversationId !== conversationId || run.requestNo !== requestNo)) {
      run.controller.abort()
      finish(run)
    }
    const lookup = jobLookup.current
    let obsolete = false
    queueMicrotask(() => {
      if (obsolete || active.current || launching.current) return
      const receipt = probe?.requestNo === requestNo ? probe.assistantId : undefined
      const key = `${requestNo}:${conversationId}:${loading}:${receipt ?? ""}`
      if (lookup.discovered === key) return
      lookup.discovered = key
      setRetryState(null)
      planRetryMessageRef.current = undefined
      setPlanHttpTerminalError(null)
      setJobs([])
      setJobNotice("")
      setJobsCursor(null)
      setTransport(null)
      if (conversationId && !loading && rateLimit.current <= Date.now()) void refreshJobs(undefined, true, receipt)
    })
    return () => { obsolete = true; lookup.sequence++ }
  }, [conversationId, finish, loading, requestNo, refreshJobs, probe])

  const stopRemote = useCallback(async (id: string) => {
    try {
      await cancelBrowserJob(id)
      await refreshJobs()
    } catch {
      if (useAgentStore.getState().conversations.requestNo === requestNo) setJobNotice("停止未确认，请刷新任务列表。")
    }
  }, [refreshJobs, requestNo])

  useEffect(() => () => {
    const run = active.current
    if (!run) return
    window.clearInterval(run.timer)
    run.controller.abort()
    active.current = null
  }, [])

  const send = useCallback(async (rawText: string, regenerate = false) => {
    const rawInput = rawText.trim()
    if (rateLimit.current > Date.now() && !useAgentStore.getState().settings.behavior.localOnly) return
    if (!rawInput || launching.current || active.current || loading) return
    launching.current = true
    let run: Run | undefined
    let errorMessage: string | undefined
    let submittedUser: string | undefined

    try {
      let st = useAgentStore.getState()
      if (!conversationReady(st) || requestNo !== st.conversations.requestNo) return
      const local = st.settings.behavior.localOnly
      const origin = "server:" + (st.conversations.currentId ?? "")
      if (!local && st.submittedDrafts[origin] && !window.confirm(st.settings.lang === "en"
        ? "The last request has no receipt yet. Sending again may incur another charge. Start a new job?"
        : "上次提交尚未确认，再次提交可能重复计费。仍要新建任务吗？")) return
      const references = regenerate ? [] : selectReferences(st)
      const session = st.sessionGeneration
      const projectId = local ? undefined : useLibrary.getState().projects[st.conversations.currentId ?? ""]
      if (local && st.conversations.currentId) return
      const provider = selectChatProvider(st)
      const citationPrefix = formatReferencesContextBlock(references, st.settings.lang)
      const userInput = citationPrefix ? `${citationPrefix}${rawInput}` : rawInput
      const issue = local && localTextIssue(userInput, provider.baseUrl, st.settings.inference.contextLimit)
      if (issue) {
        st.actions.pushToast({ messageKey: issue === "endpoint" ? "chat.local.endpoint" :
          issue === "context" ? "chat.local.context" : "chat.local.tools", variant: "error", ttlMs: 6000 })
        return
      }
      const userMessage = { id: randomChatId(), content: userInput, role: "user" as const }
      const assistant = { id: randomChatId(), content: "", role: "assistant" as const }
      const planRetryMessage = planRetryMessageRef.current

      const prior = regenerate ? findLastRegenerablePair(st.chat.messages) : null
      const historySource = prior ? st.chat.messages.slice(0, prior.trimBeforeIndex) : st.chat.messages
      let history = buildChatHistoryForExecutor(historySource).slice(-40)
      // Keep recent turns within the 1 MiB route limit even with long attached context.
      let historyBudget = 80_000
      history = history.reverse().flatMap(turn => {
        if (!historyBudget) return []
        const content = turn.content.slice(0, historyBudget)
        historyBudget -= content.length
        return [{ ...turn, content }]
      }).reverse()

      const reservation = !local && st.hosted
        ? reservationFor(userInput, provider, { inference: st.settings.inference, chatHistory: history }, 1) : undefined
      if (reservation && !window.confirm(reservationText(reservation, st.settings.lang))) return
      let convId = st.conversations.currentId
      if (!local && !convId) {
        const created = await st.actions.createConversation()
        const view = useAgentStore.getState()
        if (!conversationReady(view) || view.conversations.loadedId !== created.id ||
          view.conversations.requestNo !== requestNo + 1 || view.settings.behavior.localOnly) return
        convId = created.id
        useLibrary.getState().transferNew(convId, projectId)
        window.history.replaceState(null, "", appPath(`/?c=${encodeURIComponent(convId)}`))
        st = useAgentStore.getState()
      }

      planRetryMessageRef.current = undefined
      if (local) {
        if (prior) st.actions.setChatMessages(historySource)
        if (!regenerate) st.actions.pushChatMessage(userMessage)
        st.actions.pushChatMessage(assistant)
      } else {
        submittedUser = regenerate ? undefined : userMessage.id
        st.actions.setChatMessages([...st.chat.messages, ...(!regenerate ? [userMessage] : []), assistant])
      }
      if (!regenerate && local) {
        setInput("")
        if (citationPrefix) st.actions.clearAttachedReferences()
      }
      followBottomRef.current = true
      queueMicrotask(lockToBottomOnce)
      run = begin(assistant.id, convId, provider, local)

      if (local) {
        const { AgentExecutor } = await loadAgentExecutor()
        const executor = new AgentExecutor({
          activeProvider: provider, localOnly: true, inference: st.settings.inference,
          getChatHistory: () => history, signal: run.controller.signal, interventionSessionId: run.runId,
          sourceApiBase: window.location.origin + appPath("/").replace(/\/$/, ""),
        }, hooksFor(run))
        showResult(run, await executor.run(userInput, { planRetryMessage }))
      } else if (convId) {
        if (!regenerate) st.actions.markDraftSubmitted(origin, convId, assistant.id, rawText, references)
        rememberSubmission(convId, assistant.id)
        const accepted = await submitBrowserJob({
          projectId,
          userInput, provider: { providerId: provider.providerId, model: provider.model },
          inference: st.settings.inference, chatHistory: history, planRetryMessage, lang: st.settings.lang,
          conversationId: convId, assistantMessageId: assistant.id, userMessageId: regenerate ? undefined : userMessage.id,
        }, assistant.id, run.controller.signal, reservation)
        if (session !== useAgentStore.getState().sessionGeneration || run.controller.signal.aborted) return
        rememberSubmission(convId, assistant.id, true)
        st.actions.resolveSubmittedDraft(convId, assistant.id, true)
        if (!regenerate && isCurrent(run)) maybeAutoTitle(rawInput)
        const remote = { jobId: accepted.jobId, conversationId: convId, assistantId: assistant.id, provider }
        rememberRemoteRun(remote)
        if (run.cancelRequested) void requestRemoteCancellation(run, remote.jobId)
        launching.current = false
        await subscribe(run, remote, rawInput)
      }
    } catch (error) {
      if (run && !isCurrent(run)) return
      if (error instanceof AgentJobClientError && error.retryAfterMs) block(Date.now() + error.retryAfterMs)
      if (run?.conversationId && !run.local && !run.jobId && error instanceof AgentJobClientError &&
        error.kind === "request" && ((error.status ?? 500) < 500 || admissionDisabled(error))) {
        const current = useAgentStore.getState()
        const id = run.assistantId
        rememberSubmission(run.conversationId, id, true)
        current.actions.setChatMessages(current.chat.messages.filter(m => m.id !== id && m.id !== submittedUser))
        current.actions.resolveSubmittedDraft(run.conversationId, id, false)
        const en = current.settings.lang === "en"
        if (error.status === 401) current.actions.pushToast({ messageKey: "session.heartbeat.expired", variant: "error", ttlMs: 6200 })
        errorMessage = error.message
        setJobNotice(admissionDisabled(error) || error.message === "UnapprovedPrice" ? jobFailureText(error.message, en)
          : error.status === 428 ? (en ? "Reservation terms have changed. Refresh and review the quote before sending again."
            : "预留条件有变化，未创建任务。请刷新后重新核对。")
          : error.status === 402 ? (en ? "Insufficient credit. No new job was accepted." : "额度不足，本次未受理。")
          : error.status === 429 ? (en ? "Too many requests. Please wait before retrying." : "请求过于频繁，请稍后重试。")
          : error.status === 413 ? (en ? "The request is too large. Shorten the text or references." : "内容过大，请缩短正文或减少引用。")
          : (en ? "No new job was accepted. Check your settings and access." : "本次未受理，请核对配置和访问权限。"))
      } else if (run?.conversationId && !run.local && !run.jobId) {
        errorMessage = "SubmissionUnconfirmed"
        if (isCurrent(run)) {
          setJobNotice("提交结果待确认，请打开任务列表核对。重新提交可能重复计费。")
          if (rateLimit.current <= Date.now()) setProbe({ requestNo: run.requestNo, assistantId: run.assistantId })
        }
      } else if (run) {
        if (run.conversationId && !run.local) rememberSubmission(run.conversationId, run.assistantId, true)
        errorMessage = showError(run, error, rawInput)
      }
      else useAgentStore.getState().actions.pushToast({ messageKey: "sidebar.toast.createConversationFailed", variant: "error", ttlMs: 4500 })
    } finally {
      if (run) finish(run, errorMessage)
      // A finished SSE subscription may already have allowed another send.
      if (!active.current || active.current === run) launching.current = false
    }
  }, [begin, block, requestNo, finish, followBottomRef, hooksFor, isCurrent, loading, lockToBottomOnce, maybeAutoTitle, setInput, showError, showResult, subscribe])

  const onSend = useCallback((textOverride?: string) => send(textOverride ?? input), [input, send])

  const stopGeneration = useCallback(() => {
    const run = active.current
    if (!run || run.cancelRequested) return
    run.cancelRequested = true
    const st = useAgentStore.getState()
    if (run.local) {
      const cur = st.chat.messages.find(m => m.id === run.assistantId)?.content?.trim()
      if (!cur) st.actions.patchChatMessage(run.assistantId, { content: dictionary[st.settings.lang]["chat.stopped"] })
      run.controller.abort()
      finish(run, "cancelled")
    } else if (run.jobId) {
      setTransport({ phase: "stopping", retries: 0, lastSeq: 0 })
      void requestRemoteCancellation(run, run.jobId)
    }
  }, [finish])

  const onRegenerate = useCallback(() => {
    if (active.current || launching.current || loading) return
    if (rateLimit.current > Date.now() && !useAgentStore.getState().settings.behavior.localOnly) return
    const st = useAgentStore.getState()
    if (!conversationReady(st) || st.conversations.requestNo !== requestNo) return
    const pair = findLastRegenerablePair(st.chat.messages)
    if (!pair) {
      st.actions.pushToast({ messageKey: "chat.regenerate.none", variant: "error", ttlMs: 3200 })
      return
    }
    if (!st.hosted && !st.settings.behavior.localOnly && !window.confirm(st.settings.lang === "en"
      ? "Regeneration starts a new job and may incur additional charges. Continue?"
      : "重新生成会新建任务，可能再次产生费用。继续吗？")) return
    void send(pair.userText, true)
  }, [loading, send, requestNo])

  return { streaming, transport, jobs, refreshJobs, reconnect, jobNotice, jobsCursor, stopRemote, blockedUntil, retryState, setRetryState, planHttpTerminalError, onSend, onRegenerate, stopGeneration, planRetryMessageRef, lastAssistantIdRef }
}
