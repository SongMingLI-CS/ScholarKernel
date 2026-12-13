"use client"

import { useCallback, useEffect, useRef, useState, type MutableRefObject } from "react"
import { appPath } from "@/lib/app-path"
import { useLibrary } from "@/store/library"
import { AgentJobClientError, agentJobStreamPath, cancelBrowserJob, consumeAgentJob, submitBrowserJob } from "@/lib/agent-job-client"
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
import { buildTopologyForActiveProvider, useAgentStore } from "@/store/useAgentStore"

const OLLAMA_DEFAULT = { providerId: "ollama" as const, model: "llama3.1", baseUrl: "http://localhost:11434" }
const jobKey = (conversationId: string) => `sk:active-agent-job:${conversationId}`

type RemoteRun = {
  jobId: string
  conversationId: string
  assistantId: string
  provider: ActiveProviderConfig
}
type Run = {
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

function loadRemoteRun(conversationId: string): RemoteRun | null {
  try {
    return JSON.parse(sessionStorage.getItem(jobKey(conversationId)) ?? "null") as RemoteRun | null
  } catch {
    return null
  }
}

function rememberRemoteRun(run: RemoteRun, remove = false) {
  try {
    if (!remove) sessionStorage.setItem(jobKey(run.conversationId), JSON.stringify(run))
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
  const loading = useAgentStore(s => s.conversations.loading || !s.conversations.cloudReady)
  const [streaming, setStreaming] = useState(false)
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
    st.actions.finishInferenceStream({ runId: run.runId, now: performance.now(), ok: !error, error })
    st.actions.clearInterventionPending()
    st.actions.patchTopologyNodes({ edge: "done", route: "done", cloud: error ? "error" : "done", sink: error ? "error" : "done" })
    setStreaming(false)
    queueMicrotask(lockToBottomOnce)
  }, [lockToBottomOnce])

  const isCurrent = useCallback((run: Run) =>
    active.current === run && useAgentStore.getState().conversations.currentId === run.conversationId && !run.controller.signal.aborted, [])

  const begin = useCallback((assistantId: string, convId: string | null, provider: ActiveProviderConfig, local: boolean) => {
    const st = useAgentStore.getState()
    const runId = randomChatId()
    const controller = new AbortController()
    const timer = window.setInterval(() => {
      useAgentStore.getState().actions.tickInferenceStream({ runId, now: performance.now(), charsDelta: 0, firstToken: false })
    }, 50)
    const run: Run = { runId, assistantId, conversationId: convId, provider, controller, timer, local, cancelRequested: false }
    active.current = run
    lastAssistantIdRef.current = assistantId
    st.actions.resetWorkflowPlanOutput()
    st.actions.setTopology(buildTopologyForActiveProvider(provider))
    st.actions.patchTopologyNodes({ edge: "done", route: "running", cloud: "idle", sink: "idle" })
    st.actions.startInferenceStream({ runId, assistantMessageId: assistantId, startedAt: performance.now(), ...provider })
    setPlanHttpTerminalError(null)
    setRetryState(null)
    setStreaming(true)
    setTopologyOpen(true)
    return run
  }, [setTopologyOpen])

  const hooksFor = useCallback((run: Run) => {
    let textLength = 0
    const applyText = (text: string) => {
      if (!isCurrent(run)) return
      const st = useAgentStore.getState()
      const rendered = bubbleAfterPlanIntercept(text, st.settings.lang, run.local)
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
    if (result.document) useAgentStore.setState({ canvas: { activeDocument: result.document, canvasOpen: true } })
    st.actions.patchChatMessage(run.assistantId, { content, sources: result.sources }, run.local)
  }, [isCurrent])

  const showError = useCallback((run: Run, error: unknown, rawText: string) => {
    if (!isCurrent(run)) return
    const st = useAgentStore.getState()
    const message = formatUserFacingErrorMessage(error, st.settings.lang)
    const terminal = error instanceof AgentJobClientError ? error.event : undefined
    if (terminal?.code === "cancelled") {
      st.actions.patchChatMessage(run.assistantId, { content: terminal.displayContent ?? dictionary[st.settings.lang]["chat.stopped"] }, false)
      return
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
      const result = await consumeAgentJob(agentJobStreamPath(remote.jobId), onEvent, run.controller.signal)
      showResult(run, result)
      rememberRemoteRun(remote, true)
    } catch (error) {
      if (run.controller.signal.aborted) return
      errorMessage = showError(run, error, rawText)
      if (error instanceof AgentJobClientError && error.status !== 401) rememberRemoteRun(remote, true)
    } finally {
      finish(run, errorMessage)
    }
  }, [finish, hooksFor, isCurrent, showError, showResult])

  useEffect(() => {
    const run = active.current
    if (run && run.conversationId !== conversationId) {
      run.controller.abort()
      finish(run)
    }
    if (!conversationId || loading) return
    let obsolete = false
    queueMicrotask(() => {
      if (obsolete || active.current || launching.current) return
      const remote = loadRemoteRun(conversationId)
      if (!remote?.jobId || remote.conversationId !== conversationId || !remote.assistantId || !remote.provider) return
      const st = useAgentStore.getState()
      if (st.conversations.currentId !== conversationId) return
      if (!st.chat.messages.some(m => m.id === remote.assistantId)) {
        st.actions.setChatMessages([...st.chat.messages, { id: remote.assistantId, role: "assistant", content: "" }])
      }
      void subscribe(begin(remote.assistantId, conversationId, remote.provider, false), remote)
    })
    return () => { obsolete = true }
  }, [begin, conversationId, finish, loading, subscribe])

  useEffect(() => () => {
    const run = active.current
    if (!run) return
    window.clearInterval(run.timer)
    run.controller.abort()
    active.current = null
  }, [])

  const send = useCallback(async (rawText: string, regenerate = false) => {
    const rawInput = rawText.trim()
    if (!rawInput || launching.current || active.current || loading) return
    launching.current = true
    let run: Run | undefined
    let errorMessage: string | undefined

    try {
      let st = useAgentStore.getState()
      const local = st.settings.behavior.localOnly
      let convId = st.conversations.currentId
      if (!local && !convId) {
        const created = await st.actions.createConversation()
        convId = created.id
        window.history.replaceState(null, "", appPath(`/?c=${encodeURIComponent(convId)}`))
        st = useAgentStore.getState()
      }

      const provider = local && st.providers.active.providerId !== "ollama" ? OLLAMA_DEFAULT : st.providers.active
      if (local && provider !== st.providers.active) st.actions.setActiveProvider(provider)
      const citationPrefix = formatReferencesContextBlock(st.chat.attachedReferences, st.settings.lang)
      const userInput = citationPrefix ? `${citationPrefix}${rawInput}` : rawInput
      const userMessage = { id: randomChatId(), content: userInput, role: "user" as const }
      const assistant = { id: randomChatId(), content: "", role: "assistant" as const }
      const planRetryMessage = planRetryMessageRef.current
      planRetryMessageRef.current = undefined

      let history = buildChatHistoryForExecutor(st.chat.messages).slice(-40)
      // Keep recent turns within the 1 MiB route limit even with long attached context.
      let historyBudget = 80_000
      history = history.reverse().flatMap(turn => {
        if (!historyBudget) return []
        const content = turn.content.slice(0, historyBudget)
        historyBudget -= content.length
        return [{ ...turn, content }]
      }).reverse()

      if (local) {
        if (!regenerate) st.actions.pushChatMessage(userMessage)
        st.actions.pushChatMessage(assistant)
      } else {
        st.actions.setChatMessages([...st.chat.messages, ...(!regenerate ? [userMessage] : []), assistant])
      }
      if (!regenerate) {
        maybeAutoTitle(userInput)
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
        const accepted = await submitBrowserJob({
          projectId: useLibrary.getState().projectId,
          userInput, provider: { providerId: provider.providerId, model: provider.model },
          inference: st.settings.inference, chatHistory: history, planRetryMessage, lang: st.settings.lang,
          conversationId: convId, assistantMessageId: assistant.id, userMessageId: regenerate ? undefined : userMessage.id,
        }, assistant.id)
        const remote = { jobId: accepted.jobId, conversationId: convId, assistantId: assistant.id, provider }
        rememberRemoteRun(remote)
        if (run.cancelRequested) void requestRemoteCancellation(run, remote.jobId)
        launching.current = false
        const view = useAgentStore.getState().conversations
        if (!isCurrent(run) && !active.current && !view.loading && view.currentId === convId) {
          run = begin(assistant.id, convId, provider, false)
        }
        await subscribe(run, remote, rawInput)
      }
    } catch (error) {
      if (run) errorMessage = showError(run, error, rawInput)
      else useAgentStore.getState().actions.pushToast({ messageKey: "sidebar.toast.createConversationFailed", variant: "error", ttlMs: 4500 })
    } finally {
      if (run) finish(run, errorMessage)
      // A finished SSE subscription may already have allowed another send.
      if (!active.current || active.current === run) launching.current = false
    }
  }, [begin, finish, followBottomRef, hooksFor, isCurrent, loading, lockToBottomOnce, maybeAutoTitle, setInput, showError, showResult, subscribe])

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
      finish(run)
    } else if (run.jobId) {
      void requestRemoteCancellation(run, run.jobId)
    }
  }, [finish])

  const onRegenerate = useCallback(() => {
    if (active.current || launching.current || loading) return
    const st = useAgentStore.getState()
    const pair = findLastRegenerablePair(st.chat.messages)
    if (!pair) {
      st.actions.pushToast({ messageKey: "chat.regenerate.none", variant: "error", ttlMs: 3200 })
      return
    }
    st.actions.setChatMessages(st.chat.messages.slice(0, pair.trimBeforeIndex))
    void send(pair.userText, true)
  }, [loading, send])

  return { streaming, retryState, setRetryState, planHttpTerminalError, onSend, onRegenerate, stopGeneration, planRetryMessageRef, lastAssistantIdRef }
}
