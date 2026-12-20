import { ApiResponseError } from "@/lib/api-fetch"
import { create } from "zustand"
import { persist, subscribeWithSelector } from "zustand/middleware"

import type { ConversationSummary, ScholarDocument } from "@/lib/db-types"
import { prismaMessageToChat, chatMessageToCreateBody } from "@/lib/db-types"
import {
  appendMessage,
  clearConversationMessages,
  createConversation as apiCreateConversation,
  fetchDocument,
  deleteConversation as apiDeleteConversation,
  fetchConversation,
  fetchConversations,
  fetchSettings,
  isApiUnauthorizedError,
  patchConversation as apiPatchConversation,
} from "@/lib/conversation-api"

import {
  PROVIDER_DEFAULTS,
  normalizeProviderModel,
  resetProviderDefaults,
  scheduleSettingsSync,
  cancelSettingsSync,
} from "@/store/provider-config"
import {
  clearLegacySessionKeys,
  getRuntimeKeyForProvider,
  isUsableApiKey,
  mergeRuntimeKeysUpdate,
  sanitizeRuntimeKeys,
} from "@/store/runtime-keys"

export type {
  AgentSettings,
  ChatMessage,
  ConnectionHealth,
  CorsHelpState,
  Health,
  InferenceMetrics,
  KeyStatus,
  Lang,
  ModelConnectivity,
  PanelId,
  ProbeId,
  ProbeState,
  ProviderConfig,
  ProviderId,
  RuntimeKeyField,
  RuntimeKeys,
  StartInferenceStreamInput,
  StreamingInferenceMetrics,
  ThemeMode,
  ToastState,
  ToastVariant,
  TopologyState,
  WorkflowNode,
  WorkflowNodeProvider,
  WorkflowNodeStatus,
  WorkflowNodeType,
} from "@/store/types"

export {
  EMPTY_RUNTIME_KEYS,
  RUNTIME_KEY_FIELDS,
  getRuntimeKeyForProvider,
  hasRuntimeKeyForProvider,
  isUsableApiKey,
  mergeRuntimeKeysUpdate,
  sanitizeRuntimeKeys,
} from "@/store/runtime-keys"

import type { AcademicReference } from "@/lib/utils/citation-parser"

import type {
  AgentSettings,
  ChatMessage,
  CorsHelpState,
  InferenceMetrics,
  KeyStatus,
  Lang,
  ModelConnectivity,
  PanelId,
  ProbeId,
  ProbeState,
  ProviderConfig,
  ProviderId,
  RuntimeKeys,
  StartInferenceStreamInput,
  StreamingInferenceMetrics,
  ThemeMode,
  ToastState,
  ToastVariant,
  TopologyState,
  WorkflowNode,
  WorkflowNodeStatus,
} from "@/store/types"

const messagePersistTimers = new Map<string, ReturnType<typeof setTimeout>>()
import { clearJobReferences } from "@/lib/agent-job-client"
import { useLibrary } from "@/store/library"
import { CanvasSaveQueue, type SavePhase } from "@/lib/canvas-save-queue"

export function conversationReady(s: Pick<AgentStore, "conversations">) {
  const c = s.conversations
  return c.cloudReady && !c.loading && (c.phase === "ready"
    ? !!c.currentId && c.loadedId === c.currentId
    : c.phase === "idle" && c.currentId === null)
}

const defaultMemoryProvider = resetProviderDefaults("ollama")

function effectiveProvider(active: ProviderConfig, memory: boolean) {
  return memory && active.providerId !== "ollama" ? defaultMemoryProvider : active
}

/** Display and send through the same model without overwriting server preferences. */
export function selectChatProvider(s: Pick<AgentStore, "settings" | "providers">) {
  return effectiveProvider(s.providers.active, s.settings.behavior.localOnly)
}

const noReferences: AcademicReference[] = []
function composerKey(s: AgentStore) {
  return s.settings.behavior.localOnly ? "memory" : "server:" + (s.conversations.currentId ?? "")
}

export function selectReferences(s: AgentStore) {
  return conversationReady(s) ? s.draftReferences[composerKey(s)] ?? noReferences : noReferences
}

function omitDraft<T>(items: Record<string, T>, key: string) {
  const copy = { ...items }
  delete copy[key]
  return copy
}

function discardComposer(s: AgentStore, key: string) {
  return {
    drafts: omitDraft(s.drafts, key),
    draftReferences: omitDraft(s.draftReferences, key),
    submittedDrafts: omitDraft(s.submittedDrafts, key),
  }
}

function emptyView(s: AgentStore, currentId: string | null, loading: boolean): Partial<AgentStore> {
  return {
    conversations: { ...s.conversations, currentId, loading, phase: loading ? "loading" : "idle",
      loadedId: null, requestNo: s.conversations.requestNo + 1 },
    chat: { messages: [] },
    workflow: { version: Date.now(), activeNodeId: null, isPlannerOutput: false, nodes: [] },
    canvas: { activeDocument: null, canvasOpen: false },
    pendingCanvases: [],
    topology: buildTopologyForActiveProvider(selectChatProvider(s)),
    inference: { ...s.inference, streaming: null },
    intervention: { sessionId: null, jobId: null, pendingNodeId: null, reason: null },
  }
}

type AgentStore = {
  sessionGeneration: number
  actorId?: string
  pendingCanvases: Pick<ScholarDocument, "id" | "title">[]
  drafts: Record<string, string>
  draftReferences: Record<string, AcademicReference[]>
  submittedDrafts: Record<string, string>
  settings: AgentSettings
  ui: {
    activePanel: PanelId
    corsHelp: CorsHelpState
    toast: ToastState
    sidebarDrawerOpen: boolean
  }
  chat: {
    messages: ChatMessage[]
  }
  conversations: {
    items: ConversationSummary[]
    currentId: string | null
    loading: boolean
    cloudReady: boolean
    phase: "idle" | "loading" | "ready" | "failed"
    loadedId: string | null
    requestNo: number
  }
  keys: KeyStatus
  hosted: boolean
  runtimeKeys: RuntimeKeys | null
  providers: {
    active: ProviderConfig
  }
  probes: Record<ProbeId, ProbeState>
  connectivity: Record<string, ModelConnectivity>
  topology: TopologyState
  workflow: {
    version: number
    activeNodeId: string | null
    /** 已成功解析并下发工作流计划（用于 UI 抑制将规划 JSON 当作普通回复展示） */
    isPlannerOutput: boolean
    nodes: WorkflowNode[]
  }
  inference: {
    streaming: StreamingInferenceMetrics | null
    last: InferenceMetrics | null
    /** 最近完成的推理记录（最多 10 条），用于看板趋势图 */
    history: InferenceMetrics[]
  }
  canvas: {
    memoryDocuments?: Record<string, ScholarDocument>
    activeDocument: ScholarDocument | null
    canvasOpen: boolean
    savePhase?: SavePhase
    server?: ScholarDocument
    generatedVersion?: number
    manual?: boolean
    preview?: boolean
  }
  intervention: {
    sessionId: string | null
    jobId: string | null
    approvalId?: string
    attempt?: number
    pendingNodeId: string | null
    reason: string | null
  }

  actions: {
    setDraft: (key: string, value: string | ((previous: string) => string)) => void
    setActivePanel: (panel: PanelId) => void
    setSidebarDrawerOpen: (open: boolean) => void
    setTheme: (theme: ThemeMode) => void
    setLang: (lang: Lang) => void
    patchSettings: (patch: Partial<Omit<AgentSettings, "inference" | "behavior" | "ui">>) => void
    patchInferenceSettings: (patch: Partial<AgentSettings["inference"]>) => void
    patchBehaviorSettings: (patch: Partial<AgentSettings["behavior"]>) => void
    patchUiSettings: (patch: Partial<AgentSettings["ui"]>) => void
    clearSessionStorage: () => void
    clearAllLocalData: () => void
    importConfig: (input: { settings?: Partial<AgentSettings>; providers?: Partial<AgentStore["providers"]> }) => void
    setProbe: (id: ProbeId, patch: Partial<ProbeState>) => void
    setConnectivity: (key: string, patch: Partial<ModelConnectivity>) => void
    setActiveProvider: (patch: Partial<ProviderConfig>) => void
    resetProviderDefaults: (providerId: ProviderId) => void
    setKeyStatus: (patch: Partial<KeyStatus> | ((prev: KeyStatus) => Partial<KeyStatus>)) => void
    /** 返回当前会话明文密钥（已清洗，无占位符） */
    getRuntimeKeys: () => RuntimeKeys | null
    setRuntimeKeys: (keys: Partial<RuntimeKeys> | null) => void
    /** 云厂商 Key 是否已配置（参考 cfg.key 判空） */
    hasRuntimeKeyForProvider: (providerId: ProviderId) => boolean
    /** 401/403 时弹出可观测错误（由 ai-gateway 调用） */
    notifyAuthFailure: (detail?: string, status?: number) => void
    setTopology: (t: TopologyState) => void
    patchTopologyNodes: (patch: Partial<Record<string, TopologyState["nodes"][number]["status"]>>) => void
    setChatMessages: (messages: ChatMessage[]) => void
    pushChatMessage: (m: ChatMessage) => void
    patchChatMessage: (id: string, patch: Partial<ChatMessage>, persist?: boolean) => void
    markDraftSubmitted: (origin: string, conversationId: string, id: string, text: string, refs: AcademicReference[]) => void
    resolveSubmittedDraft: (conversationId: string, id: string, accepted: boolean) => void
    setAttachedReferences: (refs: AcademicReference[]) => void
    appendAttachedReferences: (refs: AcademicReference[]) => void
    clearAttachedReferences: () => void
    /** Route B: bootstrap cloud settings + conversation list */
    initializeCloud: () => Promise<void>
    fetchConversationsList: () => Promise<void>
    createConversation: () => Promise<ConversationSummary>
    switchConversation: (id: string) => Promise<void>
    renameConversation: (id: string, title: string) => Promise<void>
    togglePinConversation: (id: string, isPinned: boolean) => Promise<void>
    deleteConversation: (id: string) => Promise<void>
    clearCurrentConversation: () => Promise<void>
    persistChatMessage: (m: ChatMessage) => void
    setWorkflowNodes: (nodes: WorkflowNode[]) => void
    /** 新一轮对话开始时清除「规划已下发」标记，避免沿用上一次的 isPlannerOutput */
    resetWorkflowPlanOutput: () => void
    updateNodeStatus: (id: string, status: WorkflowNodeStatus, metadata?: Record<string, unknown>) => void
    patchWorkflowNode: (id: string, patch: Partial<WorkflowNode>) => void
    appendNodeLog: (id: string, line: string) => void
    applyNodeProgress: (payload: import("@/lib/agent/executor-types").NodeProgressPayload) => void
    setInterventionPending: (input: { sessionId: string; nodeId: string; reason: string; jobId?: string; approvalId?: string; attempt?: number }) => void
    clearInterventionPending: () => void
    startInferenceStream: (input: StartInferenceStreamInput) => void
    patchActiveInferenceStream: (input: {
      runId: string
      patch: Partial<Pick<StreamingInferenceMetrics, "directChat">>
    }) => void
    tickInferenceStream: (input: { runId: string; now: number; charsDelta: number; firstToken: boolean }) => void
    finishInferenceStream: (input: { runId: string; now: number; ok: boolean; error?: string }) => void
    setInferenceLast: (m: InferenceMetrics | null) => void
    openCorsHelp: (input: { providerId: ProviderId; baseUrl?: string; detail: string }) => void
    closeCorsHelp: () => void
    pushToast: (input: {
      messageKey: import("@/lib/locales").LocaleKey
      detail?: string
      variant?: ToastVariant
      ttlMs?: number
    }) => void
    closeToast: () => void
    resetTopology: () => void
    heartbeatSessionKeys: () => void
    setCanvasOpen: (open: boolean) => void
    closeCanvas: () => void
    openDocument: (documentId: string, generatedVersion?: number, signal?: AbortSignal) => Promise<boolean>
    openPendingCanvas: (id: string) => boolean
    flushPendingCanvases: () => void
    retryCanvas: () => void
    copyCanvas: () => void
    useServerCanvas: () => void
    clearSession: () => void
    hasDrafts: () => boolean
    applyScholarCanvasStream: (input: { title: string; content: string; complete: boolean; persist?: boolean }) => void
    updateCanvasContent: (content: string, documentId?: string) => void
  }
}

const now = () => Date.now()

function applyThemeToDom(theme: ThemeMode) {
  if (typeof document === "undefined") return
  document.documentElement.classList.toggle("dark", theme === "dark")
}

function applyCompactModeToDom(compactMode: boolean) {
  if (typeof document === "undefined") return
  document.documentElement.classList.toggle("sk-compact", compactMode)
}

const initialTopology: TopologyState = {
  version: 1,
  nodes: [
    { id: "edge", label: "Browser", status: "idle" },
    { id: "route", label: "Router", status: "idle" },
    { id: "cloud", label: "Cloud / Local Runtime", status: "idle" },
    { id: "sink", label: "Stream Merge", status: "idle" },
  ],
  edges: [
    { id: "e-edge-route", source: "edge", target: "route" },
    { id: "e-route-cloud", source: "route", target: "cloud" },
    { id: "e-cloud-sink", source: "cloud", target: "sink" },
  ],
}

function randomId() {
  if (typeof crypto !== "undefined" && "randomUUID" in crypto) return crypto.randomUUID()
  return `${Date.now()}-${Math.random().toString(16).slice(2)}`
}

function normalizeBaseUrl(baseUrl?: string) {
  if (!baseUrl) return ""
  return baseUrl.endsWith("/") ? baseUrl.slice(0, -1) : baseUrl
}

export function buildTopologyForActiveProvider(active: ProviderConfig): TopologyState {
  const v = Date.now()
  const base = normalizeBaseUrl(active.baseUrl)

  const mk = (nodes: TopologyState["nodes"], edges: TopologyState["edges"]): TopologyState => ({
    version: v,
    nodes,
    edges,
  })

  switch (active.providerId) {
    case "ollama":
      return mk(
        [
          { id: "edge", label: "Browser", status: "idle" },
          { id: "route", label: "Local Router", status: "idle" },
          { id: "cloud", label: `Ollama @ ${base || "http://localhost:11434"}`, status: "idle" },
          { id: "sink", label: `Model · ${active.model}`, status: "idle" },
        ],
        [
          { id: "e1", source: "edge", target: "route" },
          { id: "e2", source: "route", target: "cloud" },
          { id: "e3", source: "cloud", target: "sink" },
        ]
      )
    case "openai":
      return mk(
        [
          { id: "edge", label: "Browser", status: "idle" },
          { id: "route", label: "CORS Gateway", status: "idle" },
          { id: "cloud", label: `OpenAI @ ${base || "https://api.openai.com/v1"}`, status: "idle" },
          { id: "sink", label: `Chat Completions · ${active.model}`, status: "idle" },
        ],
        [
          { id: "e1", source: "edge", target: "route" },
          { id: "e2", source: "route", target: "cloud" },
          { id: "e3", source: "cloud", target: "sink" },
        ]
      )
    case "deepseek_openai_compat":
      return mk(
        [
          { id: "edge", label: "Browser", status: "idle" },
          { id: "route", label: "CORS Gateway", status: "idle" },
          { id: "cloud", label: `DeepSeek @ ${base || "https://api.deepseek.com/v1"}`, status: "idle" },
          { id: "sink", label: `OpenAI-compat · ${active.model}`, status: "idle" },
        ],
        [
          { id: "e1", source: "edge", target: "route" },
          { id: "e2", source: "route", target: "cloud" },
          { id: "e3", source: "cloud", target: "sink" },
        ]
      )
    case "anthropic":
      return mk(
        [
          { id: "edge", label: "Browser", status: "idle" },
          { id: "route", label: "CORS Gateway", status: "idle" },
          { id: "cloud", label: `Anthropic @ ${base || "https://api.anthropic.com"}`, status: "idle" },
          { id: "sink", label: `Messages SSE · ${active.model}`, status: "idle" },
        ],
        [
          { id: "e1", source: "edge", target: "route" },
          { id: "e2", source: "route", target: "cloud" },
          { id: "e3", source: "cloud", target: "sink" },
        ]
      )
    case "google":
      return mk(
        [
          { id: "edge", label: "Browser", status: "idle" },
          { id: "route", label: "CORS Gateway", status: "idle" },
          { id: "cloud", label: `Gemini @ ${base || "https://generativelanguage.googleapis.com"}`, status: "idle" },
          { id: "sink", label: `streamGenerateContent · ${active.model}`, status: "idle" },
        ],
        [
          { id: "e1", source: "edge", target: "route" },
          { id: "e2", source: "route", target: "cloud" },
          { id: "e3", source: "cloud", target: "sink" },
        ]
      )
    default:
      return mk(initialTopology.nodes, initialTopology.edges)
  }
}

export const useAgentStore = create<AgentStore>()(
  persist(
    subscribeWithSelector((set, get) => {
      let documentRequest = 0
      let hydration = 0
      let listRequest = 0
      const saves = new CanvasSaveQueue(({ draft, server, phase }, previousId, messageId) => {
        const st = get()
        if (st.conversations.loadedId !== draft.conversationId || st.settings.behavior.localOnly) return
        if (messageId && !draft.id.startsWith("local-")) st.actions.patchChatMessage(messageId, {
          canvas: { documentId: draft.id, generatedVersion: 1 },
        }, false)
        set(s => ({
          pendingCanvases: pendingList(draft.conversationId),
          ...(s.canvas.activeDocument?.id === previousId
            ? { canvas: { ...s.canvas, activeDocument: draft, savePhase: phase, server } }
            : {}),
        }))
      })
      // Only expose entries belonging to the loaded conversation. The save
      // queue holds the actual drafts and is dropped on identity changes.
      function pendingList(id: string) {
        return saves.pending(id).map(({ draft }) => ({ id: draft.id, title: draft.title }))
      }
      const logBuffer: Record<string, string[]> = {}
      let flushLogRaf: number | null = null

      const clearTransient = () => {
        documentRequest++
        hydration++
        listRequest++
        saves.clear()
        for (const timer of messagePersistTimers.values()) clearTimeout(timer)
        messagePersistTimers.clear()
        if (flushLogRaf != null && typeof window !== "undefined") window.cancelAnimationFrame(flushLogRaf)
        flushLogRaf = null
        for (const id of Object.keys(logBuffer)) delete logBuffer[id]
        cancelSettingsSync()
        clearJobReferences()
        clearLegacySessionKeys()
        useLibrary.getState().clear()
      }

      const changeMode = (s: AgentStore, localOnly: boolean | undefined) => {
        if (typeof localOnly !== "boolean" || s.settings.behavior.localOnly === localOnly) return {}
        const composer = discardComposer(s, "memory")
        saves.setSuspended(localOnly)
        useLibrary.getState().clear()
        return { ...emptyView(s, null, false), ...composer,
          topology: buildTopologyForActiveProvider(effectiveProvider(s.providers.active, localOnly)) }
      }

      const scheduleLogFlush = () => {
        if (typeof window === "undefined") return
        if (flushLogRaf != null) return
        const requestNo = get().conversations.requestNo
        flushLogRaf = window.requestAnimationFrame(() => {
          flushLogRaf = null
          if (requestNo !== get().conversations.requestNo) {
            for (const id of Object.keys(logBuffer)) delete logBuffer[id]
            return
          }
          set((s) => {
            const ids = Object.keys(logBuffer)
            if (ids.length === 0) return s
            const nextNodes = s.workflow.nodes.map((n) => {
              const pending = logBuffer[n.id]
              if (!pending || pending.length === 0) return n
              delete logBuffer[n.id]
              const nextLogs = [...(n.logs ?? []), ...pending].slice(-200)
              return { ...n, logs: nextLogs }
            })
            return {
              ...s,
              workflow: { ...s.workflow, version: Date.now(), nodes: nextNodes },
            }
          })
        })
      }

      return {
        sessionGeneration: 0,
        pendingCanvases: [], drafts: {}, draftReferences: {}, submittedDrafts: {},
        settings: {
          theme: "dark",
          lang: "zh",
          inference: { temperature: 0.35, maxTokens: 1024, contextLimit: 24_000 },
          behavior: { autoSearch: true, maxRetries: 1, planningDepth: "balanced", localOnly: false },
          ui: { compactMode: false, showThinking: true },
        },
        ui: { activePanel: "chat", corsHelp: { open: false }, toast: { open: false }, sidebarDrawerOpen: false },
        chat: {
          messages: [],
        },
        conversations: {
          items: [],
          currentId: null,
          loading: false,
          cloudReady: false, phase: "idle", loadedId: null, requestNo: 0,
        },
        keys: { hasMasterPassword: false, hasEncryptedKeys: false, unlocked: false },
        hosted: false,
        runtimeKeys: null,
        providers: {
          active: {
            providerId: "ollama",
            model: PROVIDER_DEFAULTS.ollama.model,
            baseUrl: PROVIDER_DEFAULTS.ollama.baseUrl,
          },
        },
        probes: {
          ollama: { health: "unknown", latencyMs: null, lastCheckedAt: null },
        },
        connectivity: {},
        topology: buildTopologyForActiveProvider({
          providerId: "ollama",
          model: PROVIDER_DEFAULTS.ollama.model,
          baseUrl: PROVIDER_DEFAULTS.ollama.baseUrl,
        }),
        workflow: { version: 1, activeNodeId: null, isPlannerOutput: false, nodes: [] },
        inference: { streaming: null, last: null, history: [] },
        canvas: { activeDocument: null, canvasOpen: false },
        intervention: { sessionId: null, jobId: null, pendingNodeId: null, reason: null },

        actions: {
          setDraft: (key, update) => set(s => {
          const drafts = { ...s.drafts }
          const text = typeof update === "function" ? update(drafts[key] ?? "") : update
          if (text) drafts[key] = text
          else delete drafts[key]
          return { drafts, submittedDrafts: omitDraft(s.submittedDrafts, key) }
        }),
          setActivePanel: (panel) => set((s) => ({ ...s, ui: { ...s.ui, activePanel: panel } })),
          setSidebarDrawerOpen: (open) => set((s) => ({ ...s, ui: { ...s.ui, sidebarDrawerOpen: open } })),
        setTheme: (theme) =>
          set((s) => {
            applyThemeToDom(theme)
            scheduleSettingsSync({ theme })
            return { ...s, settings: { ...s.settings, theme } }
          }),
        setLang: (lang) =>
          set((s) => ({
            ...s,
            settings: { ...s.settings, lang },
          })),
        patchSettings: (patch) =>
          set((s) => ({
            ...s,
            settings: { ...s.settings, theme: patch.theme ?? s.settings.theme, lang: patch.lang ?? s.settings.lang },
          })),
        patchInferenceSettings: (patch) =>
          set((s) => ({
            ...s,
            settings: { ...s.settings, inference: { ...s.settings.inference, ...patch } },
          })),
        patchBehaviorSettings: (patch) =>
          set((s) => ({
            ...s,
            ...changeMode(s, patch.localOnly),
            settings: { ...s.settings, behavior: { ...s.settings.behavior, ...patch } },
          })),
        patchUiSettings: (patch) =>
          set((s) => {
            const next = { ...s.settings.ui, ...patch }
            applyCompactModeToDom(!!next.compactMode)
            return {
              ...s,
              settings: { ...s.settings, ui: next },
            }
          }),
        clearSessionStorage: () =>
          set((s) => {
            clearLegacySessionKeys()
            scheduleSettingsSync({ runtimeKeys: null })
            return {
              ...s,
              runtimeKeys: null,
              keys: { ...s.keys, unlocked: false },
            }
          }),
        clearAllLocalData: () =>
          set((s) => {
            if (typeof window !== "undefined") {
              window.localStorage.removeItem("scholarkernel-agent-store")
              window.localStorage.removeItem("sk:keys:v1")
            }
            clearTransient()

            const nextSettings: AgentSettings = {
              theme: s.settings.theme,
              lang: s.settings.lang,
              inference: { temperature: 0.35, maxTokens: 1024, contextLimit: 24_000 },
              behavior: { autoSearch: true, maxRetries: 1, planningDepth: "balanced", localOnly: false },
              ui: { compactMode: false, showThinking: true },
            }
            applyCompactModeToDom(false)

            return {
              ...s,
              ...emptyView(s, null, false),
              sessionGeneration: s.sessionGeneration + 1,
              drafts: {}, draftReferences: {}, submittedDrafts: {},
              settings: { ...nextSettings, behavior: { ...nextSettings.behavior, localOnly: s.settings.behavior.localOnly } },
              providers: {
                ...s.providers,
                active: resetProviderDefaults("ollama"),
              },
              inference: { last: null, streaming: null, history: [] },
              workflow: { version: 1, activeNodeId: null, isPlannerOutput: false, nodes: [] },
              runtimeKeys: null,
              keys: { ...s.keys, unlocked: false, hasEncryptedKeys: false, hasMasterPassword: false },
            }
          }),
        importConfig: ({ settings, providers }) =>
          set((s) => {
            const nextSettings: AgentSettings = {
              ...s.settings,
              ...(settings ?? {}),
              inference: { ...s.settings.inference, ...(settings?.inference ?? {}) },
              // A configuration file cannot grant permission to save a local conversation.
              behavior: { ...s.settings.behavior, ...(settings?.behavior ?? {}), localOnly: s.settings.behavior.localOnly },
              ui: { ...s.settings.ui, ...(settings?.ui ?? {}) },
            }
            applyThemeToDom(nextSettings.theme)
            applyCompactModeToDom(!!nextSettings.ui.compactMode)
            const nextProviders = providers
              ? {
                  ...s.providers,
                  ...providers,
                  active: providers.active
                    ? { ...s.providers.active, ...providers.active }
                    : s.providers.active,
                }
              : s.providers
            return {
              ...s,
              settings: nextSettings,
              providers: nextProviders,
            }
          }),
        setProbe: (id, patch) =>
          set((s) => ({
            ...s,
            probes: {
              ...s.probes,
              [id]: {
                ...(s.probes[id] ?? { health: "unknown", latencyMs: null, lastCheckedAt: null }),
                ...patch,
                lastCheckedAt: now(),
              },
            },
          })),
        setConnectivity: (key, patch) =>
          set((s) => ({
            ...s,
            connectivity: {
              ...s.connectivity,
              [key]: {
                ...(s.connectivity[key] ?? {
                  health: "unknown",
                  latencyMs: null,
                  lastCheckedAt: null,
                }),
                ...patch,
                lastCheckedAt: now(),
              },
            },
          })),
        setActiveProvider: (patch) =>
          set((s) => {
            const merged: ProviderConfig = { ...s.providers.active, ...patch }
            const nextActive: ProviderConfig = {
              ...merged,
              providerId: patch.providerId ?? merged.providerId,
              model: normalizeProviderModel(merged.providerId, merged.model),
              baseUrl: patch.baseUrl !== undefined ? patch.baseUrl : merged.baseUrl,
            }
            const shouldHydrateTopology = !s.inference.streaming?.active
            return {
              ...s,
              providers: {
                ...s.providers,
                active: nextActive,
              },
              topology: shouldHydrateTopology ? buildTopologyForActiveProvider(effectiveProvider(nextActive, s.settings.behavior.localOnly)) : s.topology,
            }
          }),
        resetProviderDefaults: (providerId) =>
          set((s) => {
            const nextActive = resetProviderDefaults(providerId)
            const shouldHydrateTopology = !s.inference.streaming?.active
            return {
              ...s,
              providers: { ...s.providers, active: nextActive },
              topology: shouldHydrateTopology ? buildTopologyForActiveProvider(effectiveProvider(nextActive, s.settings.behavior.localOnly)) : s.topology,
            }
          }),
        setKeyStatus: (patch) =>
          set((s) => ({
            ...s,
            keys: { ...s.keys, ...(typeof patch === "function" ? patch(s.keys) : patch) },
          })),
        getRuntimeKeys: () => sanitizeRuntimeKeys(get().runtimeKeys),
        hasRuntimeKeyForProvider: (providerId) => {
          if (providerId === "ollama") return true
          const keys = sanitizeRuntimeKeys(get().runtimeKeys)
          return isUsableApiKey(getRuntimeKeyForProvider(keys, providerId))
        },
        notifyAuthFailure: (detail, status) =>
          set((s) => ({
            ...s,
            ui: {
              ...s.ui,
              toast: {
                open: true,
                id: randomId(),
                messageKey: "gateway.toast.authFailed",
                detail: detail || (status ? `HTTP ${status}` : undefined),
                variant: "error",
                shownAt: Date.now(),
                ttlMs: 6200,
              },
            },
          })),
        setRuntimeKeys: (keys) =>
          set((s) => {
            if (s.hosted) return s
            if (keys === null) {
              clearLegacySessionKeys()
              scheduleSettingsSync({ runtimeKeys: null })
              return {
                ...s,
                runtimeKeys: null,
                keys: { ...s.keys, unlocked: false },
              }
            }
            const sanitized = mergeRuntimeKeysUpdate(s.runtimeKeys, keys)
            clearLegacySessionKeys()
            scheduleSettingsSync({ runtimeKeys: sanitized ?? keys })
            const unlocked = sanitized != null
            return {
              ...s,
              runtimeKeys: sanitized,
              keys: { ...s.keys, unlocked },
            }
          }),
        setTopology: (t) => set((s) => ({ ...s, topology: t })),
        patchTopologyNodes: (patch) =>
          set((s) => ({
            ...s,
            topology: {
              ...s.topology,
              nodes: s.topology.nodes.map((n) => (patch[n.id] ? { ...n, status: patch[n.id]! } : n)),
            },
          })),
        setChatMessages: (messages) => set((s) => ({ ...s, chat: { ...s.chat, messages } })),
        // Keep text and references together until a receipt is confirmed. Editing either
        // disassociates the composer from the pending request, even if the text is retyped.
        markDraftSubmitted: (origin, conversationId, id, text, refs) => set(s => {
          const key = "server:" + conversationId
          if (!conversationReady(s) || composerKey(s) !== key || s.drafts[origin] !== text ||
              (s.draftReferences[origin] ?? noReferences) !== refs) return s
          const next = discardComposer(s, origin)
          next.drafts[key] = text
          if (refs.length) next.draftReferences[key] = refs
          next.submittedDrafts[key] = id
          return next
        }),
        resolveSubmittedDraft: (conversationId, id, accepted) => set(s => {
          const key = "server:" + conversationId
          if (s.submittedDrafts[key] !== id) return s
          return accepted ? discardComposer(s, key) : { submittedDrafts: omitDraft(s.submittedDrafts, key) }
        }),
        setAttachedReferences: refs => set(s => {
          if (!conversationReady(s)) return s
          const key = composerKey(s)
          const draftReferences = omitDraft(s.draftReferences, key)
          if (refs.length) draftReferences[key] = refs
          return { draftReferences, submittedDrafts: omitDraft(s.submittedDrafts, key) }
        }),
        appendAttachedReferences: refs => {
          if (refs.length) get().actions.setAttachedReferences([...selectReferences(get()), ...refs])
        },
        clearAttachedReferences: () => get().actions.setAttachedReferences([]),
        pushChatMessage: (m) => {
          set((s) => ({ ...s, chat: { ...s.chat, messages: [...s.chat.messages, m] } }))
          const convId = get().conversations.currentId
          if (!convId || m.role === "system" || !conversationReady(get()) || get().settings.behavior.localOnly) return
          void appendMessage(convId, chatMessageToCreateBody(m)).catch((e) =>
            console.error("[persist message]", e)
          )
        },
        patchChatMessage: (id, patch, persist = true) => {
          set((s) => ({
            ...s,
            chat: { ...s.chat, messages: s.chat.messages.map((m) => (m.id === id ? { ...m, ...patch } : m)) },
          }))
          const updated = get().chat.messages.find((m) => m.id === id)
          if (persist && updated) get().actions.persistChatMessage(updated)
        },
        persistChatMessage: (m) => {
          const convId = get().conversations.currentId
          if (!convId || m.role === "system" || !conversationReady(get()) || get().settings.behavior.localOnly) return

          const { sessionGeneration, conversations: { requestNo } } = get()
          const run = () => {
            const view = get()
            if (sessionGeneration !== view.sessionGeneration || requestNo !== view.conversations.requestNo ||
                !conversationReady(view) || view.settings.behavior.localOnly || convId !== view.conversations.loadedId) return
            void appendMessage(convId, chatMessageToCreateBody(m)).catch((e) =>
              console.error("[persist message]", e)
            )
          }

          const prev = messagePersistTimers.get(m.id)
          if (prev) clearTimeout(prev)
          messagePersistTimers.set(
            m.id,
            setTimeout(() => {
              messagePersistTimers.delete(m.id)
              run()
            }, 600)
          )
        },
        initializeCloud: async () => {
          const st = get()
          if (st.conversations.cloudReady) return
          const attempt = ++hydration
          const listId = ++listRequest
          set((s) => ({ ...s, conversations: { ...s.conversations, loading: true } }))
          clearLegacySessionKeys()
          try {
            const [settings, list] = await Promise.all([fetchSettings(), fetchConversations()])
            if (attempt !== hydration) return
            const cloudKeys = settings.hosted ? null : sanitizeRuntimeKeys(settings.runtimeKeys)
            const unlocked = cloudKeys != null

            if (settings.theme === "light" || settings.theme === "dark") {
              applyThemeToDom(settings.theme)
            }

            set((s) => ({
              ...s,
              settings: { ...s.settings, theme: settings.theme ?? s.settings.theme },
              actorId: settings.userId,
              hosted: settings.hosted === true,
              runtimeKeys: cloudKeys,
              keys: { ...s.keys, unlocked },
              conversations: {
                ...s.conversations,
                items: listId === listRequest ? list : s.conversations.items,
                loading: s.conversations.phase === "loading",
                cloudReady: true,
              },
            }))

            const urlConvId =
              typeof window !== "undefined"
                ? new URLSearchParams(window.location.search).get("c")
                : null

            if (get().conversations.requestNo === st.conversations.requestNo && urlConvId && list.some((c) => c.id === urlConvId)) {
              await get().actions.switchConversation(urlConvId)
            }
          } catch (e) {
            if (attempt !== hydration) return
            console.error("[initializeCloud] initialization unavailable")
            if (isApiUnauthorizedError(e)) {
              get().actions.pushToast({
                messageKey: "session.heartbeat.expired",
                variant: "error",
                ttlMs: 6200,
              })
            }
            set((s) => ({
              ...s,
              conversations: { ...s.conversations, loading: false, cloudReady: true },
            }))
          }
        },
        fetchConversationsList: async () => {
          const seq = ++listRequest
          const list = await fetchConversations()
          if (seq !== listRequest) return
          set((s) => ({ ...s, conversations: { ...s.conversations, items: list } }))
        },
        createConversation: async () => {
          const st = get()
          if (st.settings.behavior.localOnly) throw new Error("MemoryOnly")
          const requestNo = st.conversations.requestNo + 1
          set(emptyView(st, null, true))
          try {
            const conv = await apiCreateConversation()
            if (get().conversations.requestNo !== requestNo) throw new Error("ConversationChanged")
            listRequest++
            set(s => ({ conversations: {
              ...s.conversations, items: [conv, ...s.conversations.items.filter(c => c.id !== conv.id)],
              currentId: conv.id, loadedId: conv.id, loading: false, phase: "ready",
            } }))
            return conv
          } catch (error) {
            if (get().conversations.requestNo === requestNo) set(s => ({ conversations: { ...s.conversations, phase: "idle", loading: false } }))
            throw error
          }
        },
        switchConversation: async id => {
          const st = get()
          if (st.settings.behavior.localOnly) return
          if (st.conversations.currentId === id && ["loading", "ready"].includes(st.conversations.phase)) return
          const requestNo = st.conversations.requestNo + 1
          const current = () => get().conversations.requestNo === requestNo && get().conversations.currentId === id
          set(emptyView(st, id, true))
          try {
            const detail = await fetchConversation(id, { includeCanvas: true })
            if (!current()) return
            if (detail.id !== id) throw new Error("ConversationMismatch")
            const messages = detail.messages.map(prismaMessageToChat)
            const pending = saves.pending(id).at(-1)
            const document = detail.activeDocument?.conversationId === id ? detail.activeDocument : null
            set(s => ({
              chat: { messages },
              pendingCanvases: pendingList(id),
              canvas: { activeDocument: pending?.draft ?? document, canvasOpen: !!pending,
                savePhase: pending?.phase, server: pending?.server, manual: !!pending },
              conversations: { ...s.conversations, loadedId: id, loading: false, phase: "ready" },
            }))
          } catch {
            if (current()) set(s => ({ conversations: { ...s.conversations, loading: false, phase: "failed" } }))
          }
        },
        clearCurrentConversation: async () => {
          if (get().settings.behavior.localOnly) {
            set(s => discardComposer(s, "memory"))
            set(emptyView(get(), null, false))
            return
          }
          const { currentId: convId, requestNo } = get().conversations
          if (!convId || !conversationReady(get())) return
          try {
            await clearConversationMessages(convId)
          } catch (e) {
            if (e instanceof ApiResponseError && e.code === "ACTIVE_CONVERSATION_JOBS") {
              get().actions.pushToast({ messageKey: "chat.jobs.active", variant: "error", ttlMs: 7000 })
              return Promise.reject(e)
            }
            console.error("[clearCurrentConversation]", e)
            get().actions.pushToast({
              messageKey: "chat.clear.failed",
              detail: e instanceof Error ? e.message : undefined,
              variant: "error",
              ttlMs: 4200,
            })
            throw e
          }
          if (get().conversations.requestNo !== requestNo) return
          set((s) => ({
            ...s,
            chat: { messages: [] },
            workflow: { version: Date.now(), activeNodeId: null, isPlannerOutput: false, nodes: [] },
            topology: buildTopologyForActiveProvider(selectChatProvider(s)),
          }))
          get().actions.pushToast({ messageKey: "chat.clear.done", variant: "success", ttlMs: 2400 })
        },
        renameConversation: async (id, title) => {
          try {
            const generation = get().sessionGeneration
            const updated = await apiPatchConversation(id, { title })
            if (generation !== get().sessionGeneration) return
            listRequest++
            set((s) => ({
              ...s,
              conversations: {
                ...s.conversations,
                items: s.conversations.items.map((c) => (c.id === id ? { ...c, ...updated } : c)),
              },
            }))
          } catch (e) {
            console.error("[renameConversation]", e)
            get().actions.pushToast({
              messageKey: "sidebar.toast.renameFailed",
              detail: e instanceof Error ? e.message : undefined,
              variant: "error",
              ttlMs: 4200,
            })
            throw e
          }
        },
        togglePinConversation: async (id, isPinned) => {
          const generation = get().sessionGeneration
          const updated = await apiPatchConversation(id, { isPinned })
          if (generation !== get().sessionGeneration) return
          listRequest++
          set((s) => {
            const items = s.conversations.items.map((c) => (c.id === id ? { ...c, ...updated } : c))
            items.sort((a, b) => {
              if (a.isPinned !== b.isPinned) return a.isPinned ? -1 : 1
              return new Date(b.updatedAt).getTime() - new Date(a.updatedAt).getTime()
            })
            return { ...s, conversations: { ...s.conversations, items } }
          })
        },
        deleteConversation: async (id) => {
          const generation = get().sessionGeneration
          try {
            await apiDeleteConversation(id)
          } catch (e) {
            if (e instanceof ApiResponseError && e.code === "ACTIVE_CONVERSATION_JOBS") {
              get().actions.pushToast({ messageKey: "chat.jobs.active", variant: "error", ttlMs: 7000 })
              return Promise.reject(e)
            }
            console.error("[deleteConversation]", e)
            get().actions.pushToast({
              messageKey: "sidebar.toast.deleteFailed",
              detail: e instanceof Error ? e.message : undefined,
              variant: "error",
              ttlMs: 4200,
            })
            throw e
          }
          const st = get()
          if (generation !== st.sessionGeneration) return
          listRequest++
          set(s => discardComposer(s, "server:" + id))
          const remaining = st.conversations.items.filter((c) => c.id !== id)
          saves.clear(id)
          const wasCurrent = st.conversations.currentId === id
          set((s) => ({
            ...s,
            conversations: {
              ...s.conversations,
              items: remaining,
              ...(wasCurrent ? { currentId: null, loadedId: null, requestNo: s.conversations.requestNo + 1, phase: "idle" as const, loading: false } : {}),
            },
            ...(wasCurrent
              ? {
                  chat: { messages: [] },
                  canvas: { activeDocument: null, canvasOpen: false },
                  pendingCanvases: [],
                  workflow: { version: Date.now(), activeNodeId: null, isPlannerOutput: false, nodes: [] },
                  topology: buildTopologyForActiveProvider(selectChatProvider(s)),
                  inference: { ...s.inference, streaming: null },
                }
              : {}),
          }))
        },
        setWorkflowNodes: (nodes) =>
          set((s) => ({
            ...s,
            workflow: {
              ...s.workflow,
              version: Date.now(),
              nodes: nodes.map((n) => ({ ...n, logs: n.logs ?? [] })),
              activeNodeId:
                nodes.length === 0 ? null : nodes.find((n) => n.status === "running")?.id ?? s.workflow.activeNodeId,
              isPlannerOutput: nodes.length > 0,
            },
          })),
        resetWorkflowPlanOutput: () =>
          set((s) => ({
            ...s,
            workflow: { ...s.workflow, version: Date.now(), isPlannerOutput: false },
          })),
        updateNodeStatus: (id, status, metadata) =>
          set((s) => ({
            ...s,
            workflow: {
              ...s.workflow,
              version: Date.now(),
              activeNodeId: status === "running" ? id : s.workflow.activeNodeId === id ? null : s.workflow.activeNodeId,
              nodes: s.workflow.nodes.map((n) =>
                n.id === id
                  ? {
                      ...n,
                      status,
                      metadata: metadata ? { ...(n.metadata ?? {}), ...metadata } : n.metadata,
                    }
                  : n
              ),
            },
          })),
        patchWorkflowNode: (id, patch) =>
          set((s) => ({
            ...s,
            workflow: {
              ...s.workflow,
              version: Date.now(),
              activeNodeId:
                patch.status === "running" || patch.status === "pending_approval"
                  ? id
                  : patch.status
                    ? s.workflow.activeNodeId === id
                      ? null
                      : s.workflow.activeNodeId
                    : s.workflow.activeNodeId,
              nodes: s.workflow.nodes.map((n) =>
                n.id === id
                  ? {
                      ...n,
                      ...patch,
                      logs: patch.logs ?? n.logs,
                      metadata: patch.metadata ? { ...(n.metadata ?? {}), ...patch.metadata } : n.metadata,
                    }
                  : n
              ),
            },
          })),
        appendNodeLog: (id, line) =>
          set((s) => {
            // Fast path for SSR / non-window: fallback to immediate set.
            if (typeof window === "undefined") {
              return {
                ...s,
                workflow: {
                  ...s.workflow,
                  version: Date.now(),
                  nodes: s.workflow.nodes.map((n) => (n.id === id ? { ...n, logs: [...n.logs, line].slice(-200) } : n)),
                },
              }
            }

            // Buffer logs and flush in rAF to avoid over-rendering.
            ;(logBuffer[id] ??= []).push(line)
            scheduleLogFlush()
            return s
          }),
        applyNodeProgress: (payload) =>
          set((s) => ({
            ...s,
            workflow: {
              ...s.workflow,
              version: Date.now(),
              nodes: s.workflow.nodes.map((n) => {
                if (n.id !== payload.nodeId) return n
                const meta = { ...(n.metadata ?? {}) }
                const drafts = (meta["streamDrafts"] as Record<string, string> | undefined) ?? {}
                const statusLines = (meta["streamStatusLines"] as Record<string, string[]> | undefined) ?? {}

                if (
                  (payload.kind === "stream_delta" || payload.kind === "stream_complete") &&
                  typeof payload.text === "string"
                ) {
                  meta["streamDrafts"] = { ...drafts, [payload.streamId]: payload.text }
                  meta["activeStreamId"] = payload.streamId
                }

                if (payload.kind === "status_line" && payload.line) {
                  meta["streamStatusLines"] = {
                    ...statusLines,
                    [payload.streamId]: [...(statusLines[payload.streamId] ?? []), payload.line].slice(-32),
                  }
                }

                return { ...n, metadata: meta }
              }),
            },
          })),
        setInterventionPending: ({ sessionId, nodeId, reason, jobId, approvalId, attempt }) =>
          set((s) => ({
            ...s,
            intervention: { sessionId, approvalId, attempt, jobId: jobId ?? null, pendingNodeId: nodeId, reason },
          })),
        clearInterventionPending: () =>
          set((s) => ({
            ...s,
            intervention: { sessionId: null, jobId: null, pendingNodeId: null, reason: null },
          })),
        startInferenceStream: (input) =>
          set((s) => ({
            ...s,
            inference: {
              ...s.inference,
              streaming: {
                active: true,
                runId: input.runId,
                assistantMessageId: input.assistantMessageId,
                startedAt: input.startedAt,
                providerId: input.providerId,
                model: input.model,
                baseUrl: input.baseUrl,
                directChat: false,
                firstTokenAt: null,
                lastTickAt: input.startedAt,
                chars: 0,
                ttftMs: null,
                totalMs: 0,
              },
            },
          })),
        patchActiveInferenceStream: ({ runId, patch }) =>
          set((s) => {
            const cur = s.inference.streaming
            if (!cur || !cur.active || cur.runId !== runId) return s
            return {
              ...s,
              inference: {
                ...s.inference,
                streaming: { ...cur, ...patch },
              },
            }
          }),
        tickInferenceStream: ({ runId, now, charsDelta, firstToken }) =>
          set((s) => {
            const cur = s.inference.streaming
            if (!cur || !cur.active || cur.runId !== runId) return s

            const firstTokenAt = firstToken ? (cur.firstTokenAt ?? now) : cur.firstTokenAt
            const chars = cur.chars + charsDelta
            const ttftMs = firstTokenAt ? Math.round(firstTokenAt - cur.startedAt) : null
            const totalMs = Math.round(now - cur.startedAt)

            return {
              ...s,
              inference: {
                ...s.inference,
                streaming: {
                  ...cur,
                  firstTokenAt,
                  lastTickAt: now,
                  chars,
                  ttftMs,
                  totalMs,
                },
              },
            }
          }),
        finishInferenceStream: ({ runId, now, ok, error }) =>
          set((s) => {
            const cur = s.inference.streaming
            if (!cur || cur.runId !== runId) return s

            const firstTokenAt = cur.firstTokenAt
            const ttftMs = firstTokenAt ? Math.round(firstTokenAt - cur.startedAt) : null
            const totalMs = Math.round(now - cur.startedAt)

            const last: InferenceMetrics = {
              at: now,
              providerId: cur.providerId,
              model: cur.model,
              baseUrl: cur.baseUrl,
              ttftMs,
              totalMs,
              chars: cur.chars,
              ok,
              error,
            }

            return {
              ...s,
              inference: {
                streaming: null,
                last,
                history: [...s.inference.history, last].slice(-10),
              },
            }
          }),
        setInferenceLast: (m) =>
          set((s) => ({
            ...s,
            inference: {
              ...s.inference,
              last: m,
              history: m ? [...s.inference.history, m].slice(-10) : s.inference.history,
            },
          })),
        openCorsHelp: ({ providerId, baseUrl, detail }) =>
          set((s) => ({
            ...s,
            ui: {
              ...s.ui,
              corsHelp: {
                open: true,
                title: "检测到可能的 CORS 拦截",
                providerId,
                baseUrl,
                detail,
                hints: [
                  "优先方案：在本机起一个“同源网关”（例如 Next Route Handler / 本地反向代理），浏览器只访问同源路径，由网关转发到供应商域名。",
                  "开发代理：如果你用本地 dev server，可把供应商请求走 `rewrites/proxy`（避免浏览器跨域）。",
                  "不要把 API Key 写进仓库：网关侧用环境变量注入；浏览器侧仍保持“密钥不入库/不上传业务后端”的原则。",
                  "快速验证：把 Models 里的 `baseUrl` 改成你自建网关域名后，再点一次“连通性测试”。",
                ],
              },
            },
          })),
        closeCorsHelp: () => set((s) => ({ ...s, ui: { ...s.ui, corsHelp: { open: false } } })),
        pushToast: ({ messageKey, detail, variant, ttlMs }) =>
          set((s) => ({
            ...s,
            ui: {
              ...s.ui,
              toast: {
                open: true,
                id: randomId(),
                messageKey,
                detail,
                variant: variant ?? "info",
                shownAt: Date.now(),
                ttlMs: ttlMs ?? 3500,
              },
            },
          })),
        closeToast: () => set((s) => ({ ...s, ui: { ...s.ui, toast: { open: false } } })),
        resetTopology: () =>
          set((s) => ({
            ...s,
            topology: buildTopologyForActiveProvider(selectChatProvider(s)),
          })),
        heartbeatSessionKeys: () => {
          /* Route B: keys live in cloud memory; no sessionStorage heartbeat */
        },
        setCanvasOpen: (open) => set((s) => ({ ...s, canvas: { ...s.canvas, canvasOpen: open } })),
        closeCanvas: () => {
          documentRequest++
          set(s => ({ canvas: { ...s.canvas, canvasOpen: false } }))
        },
        hasDrafts: () => !!Object.keys(get().drafts).length || !!Object.keys(get().draftReferences).length || !!saves.pending().length || (get().settings.behavior.localOnly &&
          (!!get().chat.messages.length || !!get().canvas.activeDocument)),
        clearSession: () => {
          clearTransient()
          set(s => ({ ...emptyView(s, null, false), runtimeKeys: null, actorId: undefined, hosted: false,
            sessionGeneration: s.sessionGeneration + 1, drafts: {}, draftReferences: {}, submittedDrafts: {}, keys: { ...s.keys, unlocked: false },
            inference: { last: null, streaming: null, history: [] },
            ui: { ...s.ui, activePanel: "chat", corsHelp: { open: false }, toast: { open: false } },
            conversations: { ...s.conversations, items: [], currentId: null, loadedId: null,
              requestNo: s.conversations.requestNo + 1, loading: false, phase: "idle", cloudReady: false } }))
        },
        openDocument: async (documentId, generatedVersion, signal) => {
          if (signal?.aborted) return false
          const st = get()
          const { currentId, requestNo } = st.conversations
          if (!conversationReady(st)) return false
          if (st.settings.behavior.localOnly) {
            const doc = st.canvas.memoryDocuments?.[documentId]
            if (!doc || doc.id !== documentId) return false
            set({ canvas: { ...st.canvas, activeDocument: doc, canvasOpen: true, manual: true, preview: false } })
            return true
          }
          if (!currentId) return false
          const seq = ++documentRequest
          const doc = await fetchDocument(currentId, documentId, signal)
          if (signal?.aborted || seq !== documentRequest || get().conversations.requestNo !== requestNo ||
            doc.id !== documentId || doc.conversationId !== currentId) return false
          const pending = saves.find(doc)
          set({ canvas: { activeDocument: pending?.draft ?? doc, generatedVersion, canvasOpen: true,
            savePhase: pending?.phase, server: pending?.server, manual: !!pending } })
          return true
        },
        openPendingCanvas: id => {
          const st = get()
          const conversationId = st.conversations.loadedId
          if (!conversationId || !conversationReady(st) || st.settings.behavior.localOnly) return false
          const entry = saves.pending(conversationId).find(e => e.draft.id === id)
          if (!entry) return false
          documentRequest++
          set({ canvas: { activeDocument: entry.draft, savePhase: entry.phase, server: entry.server,
            canvasOpen: true, manual: true } })
          return true
        },
        flushPendingCanvases: () => {
          if (!get().settings.behavior.localOnly) saves.flushQueued()
        },
        retryCanvas: () => {
          const doc = get().canvas.activeDocument
          if (doc) void saves.retry(doc)
        },
        useServerCanvas: () => {
          const { activeDocument, server } = get().canvas
          if (!activeDocument || !server) return
          saves.discard(activeDocument)
          set({ pendingCanvases: pendingList(activeDocument.conversationId),
            canvas: { activeDocument: server, canvasOpen: true } })
        },
        copyCanvas: () => {
          const st = get()
          const prev = st.canvas.activeDocument
          if (!prev || !conversationReady(st) || st.settings.behavior.localOnly || !st.conversations.currentId) return
          const doc = { ...prev, id: `local-${randomId()}`, conversationId: st.conversations.currentId,
            title: prev.title.slice(0, 490) + " (copy)", version: 1 }
          saves.discard(prev)
          set({ canvas: { activeDocument: doc, canvasOpen: true, manual: true } })
          saves.schedule(doc, 0)
        },
        applyScholarCanvasStream: ({ title, content, complete, persist = true }) => {
          const st = get()
          const memory = st.settings.behavior.localOnly && complete && persist && !st.conversations.currentId
          if ((!memory && st.canvas.manual) || (!conversationReady(st) && (st.conversations.currentId || st.conversations.loading))) return
          const prev = st.canvas.preview ? st.canvas.activeDocument : null
          const time = new Date().toISOString()
          const doc: ScholarDocument = {
            id: prev?.id ?? `local-${randomId()}`, conversationId: st.conversations.currentId ?? "",
            title: title.trim() || "未命名文档", content, version: 1,
            createdAt: prev?.createdAt ?? time, updatedAt: time,
          }
          if (memory) {
            const messageId = st.inference.streaming?.assistantMessageId
            const memoryDocuments = { ...st.canvas.memoryDocuments, [doc.id]: doc }
            set({ canvas: st.canvas.manual ? { ...st.canvas, memoryDocuments } : { activeDocument: doc, canvasOpen: true, memoryDocuments } })
            if (messageId) st.actions.patchChatMessage(messageId, { canvas: { documentId: doc.id, generatedVersion: 1 } }, false)
            return
          }
          set({ canvas: { memoryDocuments: st.canvas.memoryDocuments, activeDocument: doc, canvasOpen: true, preview: !complete || !persist } })
          if (complete && persist && doc.conversationId && !st.settings.behavior.localOnly) {
            saves.schedule(doc, 400, st.inference.streaming?.assistantMessageId)
          }
        },
        updateCanvasContent: (content, documentId) => {
          const st = get()
          const prev = st.canvas.activeDocument
          if (!prev || (documentId && prev.id !== documentId) || prev.content === content || !conversationReady(st)) return
          const doc = { ...prev, content, updatedAt: new Date().toISOString() }
          set({ canvas: { ...st.canvas, activeDocument: doc, manual: true, preview: false,
            ...(st.settings.behavior.localOnly ? { memoryDocuments: { ...st.canvas.memoryDocuments, [doc.id]: doc } } : {}),
          } })
          if (doc.conversationId && !st.settings.behavior.localOnly && doc.conversationId === st.conversations.loadedId) {
            saves.schedule(doc)
          }
        },
      },
      }
    }),
    {
      name: "scholarkernel-agent-store",
      version: 5,
      migrate: (persisted) => {
        const p = (persisted ?? {}) as Record<string, unknown>
        // Drop legacy sensitive / ephemeral fields from older persist blobs.
        delete p.runtimeKeys
        delete p.keys
        delete p.workflow
        delete p.chat
        delete p.ui
        delete p.topology
        delete p.probes
        delete p.connectivity
        return p as Partial<AgentStore>
      },
      // Precise persistence: NEVER persist runtimeKeys/workflow/inference.streaming.
      // Only allow: settings(theme/lang), providers(config), inference.history.
      partialize: (s): Partial<AgentStore> => ({
        settings: s.settings,
        providers: s.providers,
        inference: { history: s.inference.history } as AgentStore["inference"],
      }),
      merge: (persisted, current) => {
        const p = (persisted ?? {}) as Partial<AgentStore>
        return {
          ...current,
          settings: {
            ...current.settings,
            ...(p.settings ?? {}),
            inference: { ...current.settings.inference, ...(p.settings?.inference ?? {}) },
            behavior: { ...current.settings.behavior, ...(p.settings?.behavior ?? {}) },
            ui: { ...current.settings.ui, ...(p.settings?.ui ?? {}) },
          },
          providers: p.providers ?? current.providers,
          inference: {
            ...current.inference,
            history: p.inference?.history ?? current.inference.history,
          },
        } as AgentStore
      },
      onRehydrateStorage: () => (state) => {
        clearLegacySessionKeys()
        const theme = state?.settings?.theme ?? "dark"
        applyThemeToDom(theme)
        applyCompactModeToDom(!!state?.settings?.ui?.compactMode)
      },
    }
  )
)

/** 最近一次对话推理指标（绑定 Cloud Metrics 面板） */
export const selectLastChatInference = (s: AgentStore) => s.inference.last

/** 发起云请求前调用：无 Key 则抛错（由网关层映射为 MissingApiKey） */
export function requireRuntimeKeyForProvider(
  providerId: ProviderId,
  keys?: RuntimeKeys | null
): string {
  if (providerId === "ollama") return ""
  let rk = keys ?? null
  if (!rk) {
    try {
      rk = useAgentStore.getState().runtimeKeys ?? null
    } catch {
      rk = null
    }
  }
  const key = getRuntimeKeyForProvider(rk, providerId)
  if (!isUsableApiKey(key)) throw new Error("MissingApiKey")
  return key
}
