"use client"

import { citationLabel } from "@/lib/tools/citation-verifier"
import { HumanInterventionPanel } from "@/components/human-intervention-panel"
import { WorkspaceDialog } from "@/components/workspace-dialog"
import { ProjectLibrary } from "@/components/project-library"

import { memo, useCallback, useEffect, useMemo, useRef, useState } from "react"
import { AnimatePresence, motion } from "framer-motion"
import { ArrowDown, ArrowUp, Check, Copy, Download, Eraser, FileDown, FileText, Library, Link2, Menu, Paperclip, Radio, RotateCcw, Square } from "lucide-react"

import { ComponentSandbox } from "@/components/component-sandbox"
import { AcademicMarkdown, safeMarkdownContent } from "@/components/academic-markdown"
import { AcademicThinkingSkeleton } from "@/components/academic-thinking-skeleton"
import { ActionTabBar, type ActionTabGroup } from "@/components/action-tab-bar"
import { AssistantBubbleContent } from "@/components/assistant-bubble-content"
import { ScholarCanvas, ScholarCanvasMobileDrawer } from "@/components/scholar-canvas"
import { TopologyView } from "@/components/topology-view"
import { isParallelPeerReviewActive, PeerReviewStreamPanels } from "@/components/peer-review-stream-panels"
import { MobileWorkspaceTabBar, type MobileWorkspaceTab } from "@/components/mobile-workspace-tabs"
import { WelcomeEmptyState } from "@/components/welcome-empty-state"
import { Button } from "@/components/ui/button"
import {
  copyTextToClipboard,
  deriveConversationTitle,
  downloadTextFile,
  formatConversationAsMarkdown,
  isDefaultConversationTitle,
  sanitizeExportFilename,
} from "@/lib/conversation-utils"
import { collectSourcesFromMessages, exportSourcesAsBibTeX, exportSourcesAsRIS } from "@/lib/citation-export"
import { gatherExportMetadataFromStore } from "@/lib/export-metadata"
import { downloadConversationAsDocx, downloadConversationAsPdf } from "@/lib/export-utils"
import { formatFileAttachmentBlock, readBrowserFileAsText } from "@/lib/browser-file"
import { connKey, looksLikeWorkflowPlanJson } from "@/lib/chat-bubble-utils"
import { bubbleContentToPlainText } from "@/lib/scholar-canvas"
import { useChatSend } from "@/hooks/use-chat-send"
import { useMediaQuery } from "@/hooks/use-media-query"
import { extractDoi, fetchMetadataByDoi, formatReferenceBlock } from "@/lib/reference-import"
import { parseCitations } from "@/lib/utils/citation-parser"
import { useT, t as tGlobal } from "@/lib/locales"
import { QUICK_PROMPTS } from "@/lib/quick-prompts"
import { cn } from "@/lib/utils"
import { conversationReady, selectChatProvider, selectReferences, useAgentStore } from "@/store/useAgentStore"
import { fetchDocument, listDocuments } from "@/lib/conversation-api"
import { useLibrary } from "@/store/library"
import type { LocaleKey } from "@/lib/locales"

function displayMessageContent(
  raw: unknown,
  tr: (key: LocaleKey, vars?: Record<string, string | number>) => string
): string {
  const text = safeMarkdownContent(raw)
  if (!text.trim()) return ""
  if (/^[\x00-\x08\x0B\x0C\x0E-\x1F\uFFFD]+$/.test(text.replace(/\s/g, ""))) {
    return tr("chat.unparseableContent")
  }
  if (text.trim().startsWith("{") && text.includes('"tasks"') && text.length > 400 && !text.includes("\n")) {
    return tr("chat.planJsonIntercepted")
  }
  return text
}

const SourcesFoldout = memo(function SourcesFoldout({
  sources,
  title,
  showText,
  hideText,
}: {
  sources?: Array<{ title: string; url: string; snippet?: string; publishedAt?: string }>
  title: string
  showText: string
  hideText: string
}) {
  const [open, setOpen] = useState(false)
  if (!sources || sources.length === 0) return null
  return (
    <div className="mt-3 rounded-sm border border-border/60 bg-background/25 px-3 py-2">
      <button
        type="button"
        className="flex w-full items-center justify-between gap-2 font-mono text-[11px] text-muted-foreground transition-colors hover:text-foreground"
        onClick={() => setOpen((v) => !v)}
      >
        <span className="flex items-center gap-2">
          <span className="inline-block h-1.5 w-1.5 rounded-full bg-sidebar-primary/70" />
          {title}
          <span className="rounded-sm border border-border/50 px-1.5 py-0.5 text-[10px] tabular-nums">{sources.length}</span>
        </span>
        <span className="text-[10px]">{open ? hideText : showText}</span>
      </button>
      {open ? (
        <ol className="mt-2.5 space-y-1.5 border-t border-border/40 pt-2.5">
          {sources.slice(0, 12).map((s, idx) => {
            const sid = (s as unknown as { source_id?: string }).source_id ?? String(idx + 1)
            const yearMatch = s.publishedAt?.match(/\b(19|20)\d{2}\b/)
            const year = yearMatch ? ` (${yearMatch[0]})` : s.publishedAt ? ` (${s.publishedAt})` : ""
            return (
              <li key={`${s.url}-${idx}`} className="text-[12px] leading-snug text-foreground/90">
                <span className="mr-1.5 font-mono text-[11px] text-sidebar-primary/80">[{sid}]</span>
                <a
                  className="text-foreground/95 underline decoration-border/60 underline-offset-2 transition-colors hover:text-sky-300 hover:decoration-sky-400/50"
                  href={s.url}
                  target="_blank"
                  rel="noreferrer"
                >
                  {s.title}
                </a>
                {year ? <span className="text-muted-foreground">{year}</span> : null}
              </li>
            )
          })}
        </ol>
      ) : null}
    </div>
  )
})

const MessageCopyButton = memo(function MessageCopyButton({
  content,
  label,
  onCopied,
}: {
  content: string
  label: string
  onCopied: () => void
}) {
  const [copied, setCopied] = useState(false)

  const onCopy = useCallback(async () => {
    const text = content.trim()
    if (!text) return
    const ok = await copyTextToClipboard(text)
    if (ok) {
      setCopied(true)
      onCopied()
      window.setTimeout(() => setCopied(false), 1600)
    }
  }, [content, onCopied])

  return (
    <button
      type="button"
      aria-label={label}
      title={label}
      onClick={() => void onCopy()}
      className="inline-flex h-7 w-7 items-center justify-center rounded-md border border-border/50 bg-background/50 text-muted-foreground opacity-0 transition-opacity hover:bg-background/80 hover:text-foreground group-hover:opacity-100"
    >
      {copied ? <Check className="h-3.5 w-3.5 text-emerald-400" /> : <Copy className="h-3.5 w-3.5" />}
    </button>
  )
})

export const ChatPanel = memo(function ChatPanel() {
  return (
    <ComponentSandbox moduleName={tGlobal("chat.panelModuleName")} className="h-full min-h-0">
      <ChatPanelInner />
    </ComponentSandbox>
  )
})

const TopologyMobileDrawer = memo(function TopologyMobileDrawer({
  open,
  onClose,
  conversationId,
}: {
  open: boolean
  onClose: () => void
  conversationId: string | null
}) {
  const t = useT()
  if (!open) return null
  return (
    <WorkspaceDialog label="Agent Topology" onDismiss={onClose}
      className="fixed inset-y-0 right-0 left-auto m-0 flex h-dvh max-h-none w-[min(100vw,420px)] max-w-none flex-col overflow-hidden border-l border-border/60 bg-background p-0 text-foreground backdrop:bg-black/60">
      <div className="flex shrink-0 items-center justify-between border-b border-border/60 px-4 py-3">
        <div className="font-mono text-[11px] font-semibold uppercase tracking-wider text-muted-foreground">
          Agent Topology
        </div>
        <Button
          variant="outline"
          size="sm"
          className="h-11 rounded-sm border-border/60 bg-background/40 font-mono text-[11px]"
          onClick={onClose}
        >
          {t("chat.trace.collapse")}
        </Button>
      </div>
      <div className="min-h-0 flex-1 overflow-hidden p-3">
        <TopologyView key={conversationId ?? "topology-mobile"} />
      </div>
    </WorkspaceDialog>
  )
})

const ChatPanelInner = memo(function ChatPanelInner() {
  const t = useT()
  const provider = useAgentStore(selectChatProvider)
  const connectivity = useAgentStore((s) => s.connectivity)
  const streamMetrics = useAgentStore((s) => s.inference.streaming)
  const wfNodes = useAgentStore((s) => s.workflow.nodes)
  const wfIsPlannerOutput = useAgentStore((s) => s.workflow.isPlannerOutput)
  const hasWorkflow = wfNodes.length > 0
  // Match Tailwind's md and lg thresholds, including fractional CSS widths.
  // Mount exactly one editor or workflow view across all three layouts.
  const showDesktopPanels = useMediaQuery("(min-width: 64rem)")
  const isMobile = !useMediaQuery("(min-width: 48rem)")
  const isTablet = !isMobile && !showDesktopPanels
  const activeNodeId = useAgentStore((s) => s.workflow.activeNodeId)
  const showThinkingDefault = useAgentStore((s) => s.settings.ui.showThinking)
  const lang = useAgentStore((s) => s.settings.lang)
  const chatMessages = useAgentStore((s) => s.chat.messages)
  const attachedReferences = useAgentStore(selectReferences)
  const currentConversationId = useAgentStore((s) => s.conversations.currentId)
  const conversationLoading = useAgentStore((s) => s.conversations.loading)
  const canvasOpen = useAgentStore((s) => s.canvas.canvasOpen)
  const activeDocument = useAgentStore((s) => s.canvas.activeDocument)
  const pendingCanvases = useAgentStore(s => s.pendingCanvases)
  const pushToast = useAgentStore((s) => s.actions.pushToast)
  const renameConversation = useAgentStore((s) => s.actions.renameConversation)
  const clearCurrentConversation = useAgentStore((s) => s.actions.clearCurrentConversation)
  const setSidebarDrawerOpen = useAgentStore((s) => s.actions.setSidebarDrawerOpen)
  const localOnly = useAgentStore(s => s.settings.behavior.localOnly)
  const ready = useAgentStore(conversationReady)
  const failed = useAgentStore(s => s.conversations.phase === "failed")
  const requestNo = useAgentStore(s => s.conversations.requestNo)
  const project = useLibrary(s => s.projects[currentConversationId ?? ""])
  const projectTitle = useLibrary(s => project && s.names[project])
  const draftKey = localOnly ? "memory" : `server:${currentConversationId ?? ""}`
  const input = useAgentStore(s => s.drafts[draftKey] ?? "")
  const generation = useAgentStore(s => s.sessionGeneration)
  const setInput = useCallback((update: string | ((prev: string) => string)) => {
    const state = useAgentStore.getState()
    if (state.sessionGeneration !== generation || (localOnly && state.conversations.requestNo !== requestNo)) return
    state.actions.setDraft(draftKey, update)
  }, [draftKey, generation, localOnly, requestNo])
  const [picker, setPicker] = useState<Awaited<ReturnType<typeof listDocuments>> & { requestNo: number; pending?: boolean }>()
  const lookupNo = useRef(0)
  const reading = useRef<AbortController | null>(null)
  const dismissPicker = () => {
    lookupNo.current++
    reading.current?.abort()
    setPicker(undefined)
  }
  useEffect(() => () => {
    lookupNo.current++
    reading.current?.abort()
  }, [requestNo])
  const [mobileTab, setMobileTab] = useState<MobileWorkspaceTab>("chat")
  const [topologyOpen, setTopologyOpen] = useState(() => {
    if (typeof window === "undefined") return false
    return window.matchMedia("(min-width: 64rem)").matches
  })
  const [exportBusy, setExportBusy] = useState<"word" | "pdf" | null>(null)
  const showTopologyPanel = topologyOpen && !canvasOpen
  const hasCanvas = Boolean(activeDocument && canvasOpen)
  const hasTopology = showTopologyPanel || hasWorkflow
  const activeMobileTab = (mobileTab === "canvas" && !hasCanvas) || (mobileTab === "topology" && !hasTopology)
    ? "chat" : mobileTab
  const [traceOpen, setTraceOpen] = useState<boolean>(showThinkingDefault)
  const [showScrollDown, setShowScrollDown] = useState(false)
  const [canvasHighlight, setCanvasHighlight] = useState(false)
  const canvasHighlightTimerRef = useRef<ReturnType<typeof setTimeout> | null>(null)
  const scrollRef = useRef<HTMLDivElement | null>(null)
  const bottomAnchorRef = useRef<HTMLDivElement | null>(null)
  const followBottomRef = useRef(true)
  const scrollRafRef = useRef<number | null>(null)
  const fileInputRef = useRef<HTMLInputElement | null>(null)
  const citationFileInputRef = useRef<HTMLInputElement | null>(null)

  const notifyCopied = useCallback(() => {
    pushToast({ messageKey: "chat.copy.done", variant: "success", ttlMs: 1800 })
  }, [pushToast])

  const focusCanvasPanel = useCallback(() => {
    useAgentStore.getState().actions.setCanvasOpen(true)
    setMobileTab("canvas")
    setCanvasHighlight(true)
    if (canvasHighlightTimerRef.current) clearTimeout(canvasHighlightTimerRef.current)
    canvasHighlightTimerRef.current = setTimeout(() => {
      canvasHighlightTimerRef.current = null
      setCanvasHighlight(false)
    }, 2200)
  }, [])

  useEffect(() => {
    return () => {
      if (canvasHighlightTimerRef.current) clearTimeout(canvasHighlightTimerRef.current)
    }
  }, [])

  const assistantCopyText = useCallback(
    (raw: unknown) => bubbleContentToPlainText(displayMessageContent(raw, t), lang),
    [lang, t]
  )

  const maybeAutoTitle = useCallback(
    (userText: string) => {
      const st = useAgentStore.getState()
      const convId = st.conversations.currentId
      if (!convId) return
      const conv = st.conversations.items.find((c) => c.id === convId)
      if (!conv || !isDefaultConversationTitle(conv.title)) return
      const userCount = st.chat.messages.filter((m) => m.role === "user").length
      if (userCount !== 1) return
      void renameConversation(convId, deriveConversationTitle(userText))
    },
    [renameConversation]
  )

  const scrollToBottom = useCallback(() => {
    const el = scrollRef.current
    if (el) {
      // Avoid scroll jitter during streaming: always lock to final scrollHeight.
      el.scrollTo({ top: el.scrollHeight, behavior: "auto" })
      return
    }
    bottomAnchorRef.current?.scrollIntoView({ behavior: "auto", block: "end" })
  }, [])

  const lockToBottomOnce = useCallback(() => {
    if (!followBottomRef.current) return
    // Coalesce multiple updates (streaming tokens / logs / layout) into one paint.
    if (scrollRafRef.current != null) window.cancelAnimationFrame(scrollRafRef.current)
    scrollRafRef.current = window.requestAnimationFrame(() => {
      scrollRafRef.current = null
      if (!followBottomRef.current) return
      scrollToBottom()
    })
  }, [scrollToBottom])

  // A modal must never cover the stop button just because a task started.
  const onRunTopology = useCallback((open: boolean) => {
    setTopologyOpen(open && window.matchMedia("(min-width: 64rem)").matches)
  }, [])

  const { transport, jobs, refreshJobs, reconnect, jobNotice, jobsCursor, stopRemote, blockedUntil,
    streaming,
    retryState,
    setRetryState,
    planHttpTerminalError,
    onSend,
    onRegenerate,
    stopGeneration,
    planRetryMessageRef,
  } = useChatSend({
    input,
    setInput,
    lockToBottomOnce,
    followBottomRef,
    setTopologyOpen: onRunTopology,
    maybeAutoTitle,
  })

  const onClearChat = useCallback(() => {
    if (streaming) return
    if (chatMessages.filter((m) => m.role !== "system").length === 0) return
    if (typeof window !== "undefined" && !window.confirm(t("chat.clear.confirm"))) return
    void clearCurrentConversation().catch(() => undefined)
  }, [chatMessages, clearCurrentConversation, streaming, t])

  const onExportConversation = useCallback(() => {
    const st = useAgentStore.getState()
    const exportable = st.chat.messages.filter((m) => m.role !== "system" || m.content.trim())
    if (exportable.length === 0) {
      pushToast({ messageKey: "chat.export.empty", variant: "error", ttlMs: 3200 })
      return
    }
    const conv = st.conversations.items.find((c) => c.id === st.conversations.currentId)
    const title = conv?.title ?? t("chat.defaultTitle")
    const meta = gatherExportMetadataFromStore({
      providers: st.providers,
      inference: st.inference,
      workflow: st.workflow,
      chat: st.chat,
      canvas: st.canvas,
      settings: st.settings,
    })
    const md = formatConversationAsMarkdown(title, exportable, meta, st.settings.lang)
    downloadTextFile(sanitizeExportFilename(title), md)
    pushToast({ messageKey: "chat.export.done", variant: "success", ttlMs: 2400 })
  }, [pushToast, t])

  const onExportBibTeX = useCallback(() => {
    const sources = collectSourcesFromMessages(useAgentStore.getState().chat.messages)
    if (!sources.length) {
      pushToast({ messageKey: "chat.export.citations.empty", variant: "error", ttlMs: 3200 })
      return
    }
    const conv = useAgentStore.getState().conversations.items.find((c) => c.id === useAgentStore.getState().conversations.currentId)
    const base = sanitizeExportFilename(conv?.title ?? "references").replace(/\.md$/, "")
    downloadTextFile(`${base}.bib`, exportSourcesAsBibTeX(sources), "application/x-bibtex;charset=utf-8")
    pushToast({ messageKey: "chat.export.citations.done", variant: "success", ttlMs: 2400 })
  }, [pushToast])

  const onExportRIS = useCallback(() => {
    const sources = collectSourcesFromMessages(useAgentStore.getState().chat.messages)
    if (!sources.length) {
      pushToast({ messageKey: "chat.export.citations.empty", variant: "error", ttlMs: 3200 })
      return
    }
    const conv = useAgentStore.getState().conversations.items.find((c) => c.id === useAgentStore.getState().conversations.currentId)
    const base = sanitizeExportFilename(conv?.title ?? "references").replace(/\.md$/, "")
    downloadTextFile(`${base}.ris`, exportSourcesAsRIS(sources), "application/x-research-info-systems;charset=utf-8")
    pushToast({ messageKey: "chat.export.citations.done", variant: "success", ttlMs: 2400 })
  }, [pushToast])

  const getExportContext = useCallback(() => {
    const st = useAgentStore.getState()
    const exportable = st.chat.messages.filter((m) => m.role !== "system" || m.content.trim())
    const conv = st.conversations.items.find((c) => c.id === st.conversations.currentId)
    const title = conv?.title ?? t("chat.defaultTitle")
    const base = sanitizeExportFilename(title).replace(/\.md$/, "")
    const meta = gatherExportMetadataFromStore({
      providers: st.providers,
      inference: st.inference,
      workflow: st.workflow,
      chat: st.chat,
      canvas: st.canvas,
      settings: st.settings,
    })
    return { exportable, title, base, meta, lang: st.settings.lang }
  }, [t])

  const onExportWord = useCallback(async () => {
    const { exportable, title, base, meta, lang } = getExportContext()
    if (exportable.length === 0) {
      pushToast({ messageKey: "chat.export.empty", variant: "error", ttlMs: 3200 })
      return
    }
    setExportBusy("word")
    try {
      await downloadConversationAsDocx(`${base}.docx`, title, exportable, meta, lang)
      pushToast({ messageKey: "chat.export.word.done", variant: "success", ttlMs: 2400 })
    } catch (e) {
      console.error("[export word]", e)
      pushToast({ messageKey: "chat.export.word.failed", variant: "error", ttlMs: 3200 })
    } finally {
      setExportBusy(null)
    }
  }, [getExportContext, pushToast])

  const onExportPdf = useCallback(async () => {
    const { exportable, title, base, meta, lang } = getExportContext()
    if (exportable.length === 0) {
      pushToast({ messageKey: "chat.export.empty", variant: "error", ttlMs: 3200 })
      return
    }
    setExportBusy("pdf")
    try {
      await downloadConversationAsPdf(`${base}.pdf`, title, exportable, meta, lang)
      pushToast({ messageKey: "chat.export.pdf.done", variant: "success", ttlMs: 2400 })
    } catch (e) {
      console.error("[export pdf]", e)
      pushToast({ messageKey: "chat.export.pdf.failed", variant: "error", ttlMs: 3200 })
    } finally {
      setExportBusy(null)
    }
  }, [getExportContext, pushToast])

  const processCitationImport = useCallback(
    (raw: string) => {
      try {
        const refs = parseCitations(raw)
        if (!refs.length) {
          pushToast({ messageKey: "chat.citation.import.empty", variant: "error", ttlMs: 4200 })
          return
        }
        useAgentStore.getState().actions.appendAttachedReferences(refs)
        pushToast({
          messageKey: "chat.citation.import.done",
          variant: "success",
          ttlMs: 3200,
        })
      } catch {
        pushToast({ messageKey: "chat.citation.import.failed", variant: "error", ttlMs: 4200 })
      }
    },
    [pushToast]
  )

  const onImportCitations = useCallback(() => {
    if (streaming) return
    const pasted = typeof window !== "undefined" ? window.prompt(t("chat.citation.import.prompt")) : null
    if (pasted?.trim()) {
      processCitationImport(pasted)
      return
    }
    citationFileInputRef.current?.click()
  }, [processCitationImport, streaming, t])

  const onCitationFileSelected = useCallback(
    async (file: File | null) => {
      if (!file || streaming) return
      try {
        const snapshot = useAgentStore.getState()
        const text = await readBrowserFileAsText(file, undefined, snapshot.settings.behavior.localOnly)
        if (snapshot.conversations.requestNo !== useAgentStore.getState().conversations.requestNo) return
        processCitationImport(text)
      } catch (e) {
        const msg = e instanceof Error ? e.message : String(e)
        pushToast({
          messageKey: "chat.citation.import.failed",
          detail: msg,
          variant: "error",
          ttlMs: 4200,
        })
      } finally {
        if (citationFileInputRef.current) citationFileInputRef.current.value = ""
      }
    },
    [processCitationImport, pushToast, streaming]
  )

  const onImportDoi = useCallback(async () => {
    if (streaming) return
    const st = useAgentStore.getState()
    if (st.settings.behavior.localOnly || !conversationReady(st)) return
    const raw = typeof window !== "undefined" ? window.prompt(t("chat.doi.prompt")) : null
    if (!raw?.trim()) return
    const doi = extractDoi(raw)
    if (!doi) {
      pushToast({ messageKey: "chat.doi.failed", variant: "error", ttlMs: 4200 })
      return
    }
    try {
      const meta = await fetchMetadataByDoi(doi)
      if (st.conversations.requestNo !== useAgentStore.getState().conversations.requestNo) return
      if (!meta) {
        pushToast({ messageKey: "chat.doi.failed", variant: "error", ttlMs: 4200 })
        return
      }
      const block = `${formatReferenceBlock(meta)}\n\n`
      setInput((prev) => (prev.trim() ? `${block}${prev}` : block))
      pushToast({ messageKey: "chat.doi.done", variant: "success", ttlMs: 2400 })
    } catch {
      pushToast({ messageKey: "chat.doi.failed", variant: "error", ttlMs: 4200 })
    }
  }, [pushToast, streaming, t, setInput])

  const onPickFile = useCallback(() => {
    if (streaming) return
    fileInputRef.current?.click()
  }, [streaming])

  const onFileSelected = useCallback(
    async (file: File | null) => {
      if (!file || streaming) return
      try {
        const snapshot = useAgentStore.getState()
        const text = await readBrowserFileAsText(file, undefined, snapshot.settings.behavior.localOnly)
        if (snapshot.conversations.requestNo !== useAgentStore.getState().conversations.requestNo) return
        const block = formatFileAttachmentBlock(file.name, text)
        setInput((prev) => (prev.trim() ? `${block}${prev}` : block))
        pushToast({ messageKey: "chat.upload.done", variant: "success", ttlMs: 2400 })
      } catch (e) {
        const msg = e instanceof Error ? e.message : String(e)
        pushToast({
          messageKey: "chat.upload.failed",
          detail: msg,
          variant: "error",
          ttlMs: 4200,
        })
      } finally {
        if (fileInputRef.current) fileInputRef.current.value = ""
      }
    },
    [pushToast, streaming, setInput]
  )

  const lastAssistantId = useMemo(() => {
    for (let i = chatMessages.length - 1; i >= 0; i--) {
      if (chatMessages[i]?.role === "assistant") return chatMessages[i]!.id
    }
    return null
  }, [chatMessages])

  const hasUserFacingMessages = useMemo(
    () => chatMessages.some((m) => m.role === "user" || m.role === "assistant"),
    [chatMessages]
  )

  useEffect(() => {
    // A new workflow may unfold on a wide display. Subsequent progress
    // events must not take over a phone tab or reopen a dismissed drawer.
    if (showDesktopPanels && hasWorkflow) setTopologyOpen(true)
  }, [hasWorkflow, showDesktopPanels])

  useEffect(() => {
    if (!hasCanvas) setMobileTab(tab => tab === "canvas" ? "chat" : tab)
  }, [hasCanvas])

  const handleMobileTabChange = useCallback((tab: MobileWorkspaceTab) => {
    setMobileTab(tab)
    if (tab === "canvas") {
      useAgentStore.getState().actions.setCanvasOpen(true)
    }
    if (tab === "topology") {
      setTopologyOpen(true)
    }
  }, [])

  useEffect(() => {
    if (followBottomRef.current) lockToBottomOnce()
  }, [lockToBottomOnce, chatMessages, streamMetrics, wfNodes])

  const hotkeysHint = useMemo(() => {
    const isMac = typeof navigator !== "undefined" && /Mac/i.test(navigator.platform)
    return isMac ? t("chat.hotkey.mac") : t("chat.hotkey.win")
  }, [t])

  const charsPerSec = useMemo(() => {
    if (!streamMetrics?.active || streamMetrics.totalMs <= 0) return null
    return Math.round((streamMetrics.chars / streamMetrics.totalMs) * 1000)
  }, [streamMetrics])

  useEffect(() => {
    return () => {
      if (scrollRafRef.current != null) window.cancelAnimationFrame(scrollRafRef.current)
    }
  }, [])

  const providerName = useMemo(() => {
    const key = `provider.name.${provider.providerId}` as LocaleKey
    const localized = t(key)
    return localized === (key as unknown as string) ? provider.providerId : localized
  }, [provider.providerId, t])

  const hasExportableContent = chatMessages.filter((m) => m.role !== "system").length > 0
  const exportDisabled = streaming || exportBusy !== null || !hasExportableContent

  const headerActionGroups = useMemo((): ActionTabGroup[] => {
    return [
      {
        id: "session",
        label: t("actionTabs.session"),
        items: [
          {
            id: "clear",
            label: t("chat.clear"),
            icon: <Eraser className="h-3.5 w-3.5" />,
            onClick: onClearChat,
            disabled: streaming || !hasExportableContent,
          },
          {
            id: "regenerate",
            label: t("chat.regenerate"),
            icon: <RotateCcw className="h-3.5 w-3.5" />,
            onClick: onRegenerate,
            disabled: streaming || !lastAssistantId,
          },
        ],
      },
      {
        id: "export",
        label: t("actionTabs.export"),
        items: [
          {
            id: "md",
            label: t("chat.export"),
            icon: <Download className="h-3.5 w-3.5" />,
            onClick: onExportConversation,
            disabled: !hasExportableContent,
          },
          {
            id: "word",
            label: t("chat.export.word"),
            icon: <FileText className="h-3.5 w-3.5" />,
            onClick: () => void onExportWord(),
            disabled: exportDisabled,
          },
          {
            id: "pdf",
            label: t("chat.export.pdf"),
            icon: <FileDown className="h-3.5 w-3.5" />,
            onClick: () => void onExportPdf(),
            disabled: exportDisabled,
          },
          {
            id: "bibtex",
            label: t("chat.export.bibtex"),
            onClick: onExportBibTeX,
            disabled: streaming,
          },
          {
            id: "ris",
            label: t("chat.export.ris"),
            onClick: onExportRIS,
            disabled: streaming,
          },
        ],
      },
      {
        id: "view",
        label: t("actionTabs.view"),
        items: [
          {
            id: "trace",
            label: traceOpen ? t("chat.trace.hide") : t("chat.trace.show"),
            onClick: () => setTraceOpen((v) => !v),
            active: traceOpen,
          },
          {
            id: "topology",
            label: topologyOpen ? t("chat.topology.hide") : t("chat.topology.show"),
            onClick: () => setTopologyOpen((v) => !v),
            active: topologyOpen,
          },
        ],
      },
    ]
  }, [
    exportDisabled,
    hasExportableContent,
    lastAssistantId,
    onClearChat,
    onExportBibTeX,
    onExportConversation,
    onExportPdf,
    onExportRIS,
    onExportWord,
    onRegenerate,
    streaming,
    t,
    topologyOpen,
    traceOpen,
  ])

  const liveStatusText = useMemo(() => {
    const running = wfNodes.find((n) => n.status === "running")
    if (!running) return ""
    const lastLog = (running.logs ?? []).slice(-1)[0]
    if (typeof lastLog === "string" && lastLog.trim()) return lastLog.trim()
    if (running.type === "research") return t("agent.status.searching" as LocaleKey)
    if (running.type === "read_file") return t("agent.status.reading" as LocaleKey)
    return t("agent.status.thinking" as LocaleKey)
  }, [t, wfNodes])

  const hasRunningWorkflow = useMemo(() => wfNodes.some((n) => n.status === "running"), [wfNodes])

  const showHeaderLive = Boolean(streaming || streamMetrics?.active || hasRunningWorkflow)

  const liveLogTape = useMemo(() => {
    const running = wfNodes.find((n) => n.status === "running")
    const lines = running?.logs ?? []
    if (!running || lines.length === 0) return ""
    return lines
      .slice(-8)
      .map((s) => String(s).trim())
      .filter(Boolean)
      .join("  ·  ")
  }, [wfNodes])

  const activeNode = useMemo(() => {
    if (!activeNodeId) return null
    return wfNodes.find((n) => n.id === activeNodeId) ?? null
  }, [activeNodeId, wfNodes])

  const activeNodeLogs = useMemo(() => {
    const lines = activeNode?.logs ?? []
    return lines.slice(-24)
  }, [activeNode?.logs])

  const parallelPeerReview = useMemo(() => isParallelPeerReviewActive(wfNodes), [wfNodes])

  useEffect(() => {
    setTopologyOpen(false)
    setRetryState(null)
    setMobileTab("chat")
  }, [currentConversationId, requestNo, setRetryState])

  useEffect(() => {
    const onKey = (e: KeyboardEvent) => {
      if (e.key !== "Escape" || e.defaultPrevented || document.querySelector("dialog[open]") ||
        useAgentStore.getState().ui.sidebarDrawerOpen) return
      if (streaming) {
        e.preventDefault()
        stopGeneration()
      }
    }
    window.addEventListener("keydown", onKey)
    return () => window.removeEventListener("keydown", onKey)
  }, [stopGeneration, streaming])

  const downloadSavedDocument = async (id: string) => {
    if (localOnly || !currentConversationId) return
    const current = () => {
      const s = useAgentStore.getState()
      return conversationReady(s) && !s.settings.behavior.localOnly && s.conversations.requestNo === requestNo &&
        s.conversations.loadedId === currentConversationId
    }
    if (!current()) return
    try {
      const doc = await fetchDocument(currentConversationId, id)
      if (!current()) return
      if (doc.conversationId !== currentConversationId || doc.id !== id) throw new Error("DocumentMismatch")
      downloadTextFile(sanitizeExportFilename(`${doc.id.slice(-6)}-v${doc.version}-${doc.title}`), doc.content)
    } catch {
      if (current()) pushToast({ messageKey: "chat.canvas.unavailable", variant: "error" })
    }
  }

  const viewDocument = async (id?: string, version?: number, cursor?: string) => {
    const seq = ++lookupNo.current
    reading.current?.abort()
    const st = useAgentStore.getState()
    if (!conversationReady(st) || st.conversations.requestNo !== requestNo) return
    if (localOnly) {
      if (id && await st.actions.openDocument(id, version)) focusCanvasPanel()
      else if (activeDocument && st.canvas.preview) focusCanvasPanel()
      else pushToast({ messageKey: "chat.canvas.unavailable", variant: "error" })
      return
    }
    if (!currentConversationId) return
    try {
      if (id) {
        const controller = new AbortController()
        reading.current = controller
        if (await st.actions.openDocument(id, version, controller.signal) && seq === lookupNo.current) {
          setPicker(undefined)
          focusCanvasPanel()
        }
      } else {
        const result = await listDocuments(currentConversationId, cursor)
        if (seq === lookupNo.current && useAgentStore.getState().conversations.requestNo === requestNo) {
          setPicker({ ...result, requestNo })
        }
      }
    } catch {
      if (seq === lookupNo.current && useAgentStore.getState().conversations.requestNo === requestNo)
        pushToast({ messageKey: "chat.canvas.unavailable", variant: "error" })
    }
  }

  if (failed && currentConversationId) return (
    <div role="alert" className="m-auto space-y-3 p-6">
      <p>{t("chat.load.failed")}</p>
      <Button onClick={() => void useAgentStore.getState().actions.switchConversation(currentConversationId)}>
        {lang === "zh" ? "重试" : "Retry"}
      </Button>
    </div>
  )
  if (!ready || conversationLoading) {
    return (
      <div className="flex h-full min-h-0 items-center justify-center">
        <div className="font-mono text-[13px] text-muted-foreground">{t("chat.loading")}</div>
      </div>
    )
  }

  return (
    <div key={currentConversationId ?? "no-conv"} className="relative flex h-full min-h-0 min-w-0 flex-col overflow-hidden">
      <div className="flex max-h-[24dvh] shrink-0 flex-wrap items-center justify-center gap-x-2 overflow-y-auto border-b px-3 py-1 text-center text-xs text-muted-foreground">
        {localOnly ? t("chat.local.notice") : t("chat.server.notice")}
        {!localOnly && currentConversationId && <button className="underline" onClick={() => void viewDocument()}>
          {lang === "zh" ? "会话文稿" : "Documents"}
        </button>}
        {!localOnly && currentConversationId && pendingCanvases.length > 0 && (
          <button type="button" className="min-h-9 underline" aria-haspopup="dialog" onClick={() => {
            dismissPicker()
            setPicker({ requestNo, pending: true, items: [], nextCursor: null })
          }}>
            {lang === "zh" ? "未确认文稿" : "Unconfirmed drafts"} ({pendingCanvases.length})
          </button>
        )}
        {!localOnly && project && <button className="max-w-full truncate underline" onClick={() => useLibrary.getState().select(currentConversationId)}>
          {projectTitle ?? project} ×
        </button>}
      </div>
      {currentConversationId && !localOnly && <details className="max-h-[30dvh] shrink-0 overflow-y-auto border-b px-4 py-1 text-xs [overflow-wrap:anywhere]" open={!!jobNotice || transport?.phase === "paused" || undefined}>
        <summary className="cursor-pointer">
          任务与恢复 {jobs.length ? `(${jobs.length})` : ""}
          {transport?.phase === "retrying" && ` · 正在重新连接，已收到第 ${transport.lastSeq} 条事件，服务器可能仍在生成`}
          {transport?.phase === "stopping" && " · 正在请求停止"}
          {transport?.phase === "auth" && " · 请重新登录"}
          {transport?.phase === "paused" && " · 连接暂停，任务可能仍在运行"}
          {blockedUntil > 0 && (blockedUntil > 8.64e15 ? " · 服务器暂不允许重试" : ` · ${new Date(blockedUntil).toLocaleString()} 后可重试`)}
        </summary>
        <div className="max-h-40 space-y-2 overflow-auto py-2">
          <p role="status">{jobNotice}</p>
          <Button size="sm" variant="outline" disabled={!!blockedUntil} onClick={() => void refreshJobs()}>刷新任务</Button>
          {jobsCursor && <Button size="sm" disabled={!!blockedUntil} onClick={() => void refreshJobs(jobsCursor)}>下一页</Button>}
          {jobs.map(job => <div key={job.jobId} className="flex flex-wrap items-center gap-3">
            <span>{job.provider.model} · {job.jobId.slice(-6)} · 第 {job.attempt} 轮 · {job.status}</span>
            {job.canResume && <button className="underline" disabled={streaming || !!blockedUntil} onClick={() => void reconnect(job, true)}>续跑原任务</button>}
            {job.status !== "cancelled" && job.status !== "error" && <button className="underline" disabled={streaming || !!blockedUntil}
              onClick={() => void reconnect(job)}>{job.status === "done" ? "读取结果" : "恢复连接"}</button>}
            {["running", "pending", "waiting_approval"].includes(job.status) && <button className="underline"
              onClick={() => void stopRemote(job.jobId)}>停止任务</button>}
          </div>)}
        </div>
      </details>}
      <HumanInterventionPanel />
      {picker?.requestNo === requestNo && <WorkspaceDialog
        label={picker.pending ? (lang === "zh" ? "未确认文稿" : "Unconfirmed drafts") : (lang === "zh" ? "会话文稿" : "Documents")}
        onDismiss={dismissPicker}
        className="m-auto max-h-[90dvh] w-[min(94vw,36rem)] overflow-auto overscroll-contain rounded-lg border bg-background p-0 text-sm text-foreground shadow-xl backdrop:bg-black/60">
        <div className="space-y-1 px-3 pb-3 [overflow-wrap:anywhere]">
          <header className="sticky top-0 flex items-center justify-between gap-2 border-b bg-background py-1">
            <strong>{picker.pending ? (lang === "zh" ? "未确认文稿" : "Unconfirmed drafts") : (lang === "zh" ? "会话文稿" : "Documents")}</strong>
            <button className="size-11 text-xl" aria-label="Close" onClick={dismissPicker}>×</button>
          </header>
          {picker.pending && <>
            <p className="py-2 text-xs text-muted-foreground">{pendingCanvases.length
              ? (lang === "zh" ? "草稿只留在当前页面。请先重试或下载，再刷新、退出或关闭页面。" : "Drafts are kept in this tab. Retry or download before reloading, signing out or closing it.")
              : (lang === "zh" ? "当前会话已无待确认文稿。" : "No drafts awaiting confirmation.")}</p>
            {pendingCanvases.map(item => <button key={item.id} className="block min-h-11 w-full py-1 text-left underline"
              onClick={() => {
                const st = useAgentStore.getState()
                if (st.conversations.requestNo !== requestNo || !st.actions.openPendingCanvas(item.id)) return
                dismissPicker()
                focusCanvasPanel()
              }}>{item.title} · {item.id.slice(-6)}</button>)}
          </>}
          {picker.items.map(item => <button key={item.id} className="block min-h-11 w-full py-1 text-left underline" onClick={() => void viewDocument(item.id)}>
            {item.title} · v{item.version} · {new Date(item.updatedAt).toLocaleString()} · {item.id.slice(-6)}
          </button>)}
          {!picker.pending && !picker.items.length && <p>{t("chat.canvas.unavailable")}</p>}
          {picker.nextCursor && <Button className="h-11" size="sm" onClick={() => void viewDocument(undefined, undefined, picker.nextCursor ?? undefined)}>
            {lang === "zh" ? "下一页" : "Next"}
          </Button>}
        </div>
      </WorkspaceDialog>}
      <header className="sk-workspace-header relative z-20 shrink-0 border-b border-border/60 bg-background/85 backdrop-blur-md dark:bg-[#0a0a0a]/85">
        <div
          className={cn(
            "sk-chat-heading mx-auto flex w-full min-w-0 items-center justify-between gap-2 px-4 py-3",
            !showTopologyPanel && !canvasOpen && "max-w-[1200px]"
          )}
        >
          <div className="flex min-w-0 flex-1 items-center gap-2">
            <Button
              type="button"
              variant="ghost"
              size="icon-sm"
              className="size-11 shrink-0 lg:hidden"
              aria-label="Open conversation history"
              onClick={() => setSidebarDrawerOpen(true)}
            >
              <Menu className="h-5 w-5" />
            </Button>
            <div className="min-w-0">
            <div className="flex items-center gap-2">
              <Radio className="h-4 w-4 shrink-0 text-emerald-400/90" />
              <span className="truncate font-mono text-sm font-semibold tracking-wide text-foreground/95">{t("chat.title")}</span>
              <span className="sk-stream-badge shrink-0 rounded-sm border border-border/60 bg-muted/15 px-2 py-0.5 font-mono text-[10px] uppercase tracking-wider text-muted-foreground">
                {t("chat.stream")}
              </span>
            </div>
            <div data-testid="chat-provider" className="mt-0.5 truncate font-mono text-[11px] text-muted-foreground">
              {t("chat.provider")} ·{" "}
              <span className="inline-flex items-center gap-2">
                <span
                  className={cn(
                    "sk-conn-dot inline-flex h-2 w-2 rounded-full",
                    (() => {
                      const k = connKey(provider.providerId, provider.baseUrl, provider.model)
                      const c = connectivity[k]
                      if (c?.health === "online") return "bg-emerald-400/90"
                      if (c?.health === "offline") return "bg-rose-400/90"
                      return "bg-muted-foreground/60"
                    })()
                  )}
                />
                <span className="text-muted-foreground/90">{providerName}</span>
              </span>{" "}
              / {provider.model}
            </div>
            {showHeaderLive ? (
              <div className="mt-1 space-y-1">
                {liveStatusText ? (
                  <div className="truncate font-mono text-[11px] text-amber-200/90">[{liveStatusText}]</div>
                ) : null}
                {liveLogTape ? (
                  <div className="relative overflow-hidden rounded-sm border border-emerald-500/20 bg-background/40 px-2 py-1 font-mono text-[10px] text-emerald-200/90">
                    <motion.div
                      key={liveLogTape}
                      initial={{ x: 0, opacity: 0.9 }}
                      animate={{ x: [-4, -220] }}
                      transition={{ duration: 3.2, ease: "linear", repeat: Number.POSITIVE_INFINITY }}
                      className="whitespace-nowrap"
                    >
                      {liveLogTape}
                      <span className="px-6 opacity-60">|</span>
                      {liveLogTape}
                    </motion.div>
                  </div>
                ) : null}
              </div>
            ) : null}
            </div>
          </div>

          <div className="flex min-w-0 shrink-0 flex-col items-end">
            <ActionTabBar groups={headerActionGroups} defaultGroupId="export" className="max-w-[26rem]"
              compactLabel={lang === "zh" ? "更多操作" : "More actions"} closeLabel={lang === "zh" ? "关闭" : "Close"} />
          </div>
        </div>
      </header>

      <MobileWorkspaceTabBar
        active={activeMobileTab}
        onChange={handleMobileTabChange}
        showCanvas={hasCanvas}
        showTopology={hasTopology}
      />

      <AnimatePresence>
        {streamMetrics?.active ? (
          <motion.div
            key="infer-strip"
            initial={{ opacity: 0, y: -6 }}
            animate={{ opacity: 1, y: 0 }}
            exit={{ opacity: 0, y: -6 }}
            transition={{ duration: 0.2 }}
            className="sk-stream-stats pointer-events-none relative z-10 flex justify-center px-4"
          >
            <div className="font-mono text-[11px] tracking-wide text-foreground/90">
              <div className="inline-flex flex-wrap items-center gap-x-4 gap-y-1 rounded-sm border border-emerald-500/25 bg-background/70 px-4 py-2 shadow-[0_0_0_1px_oklch(0.72_0.19_145/0.12)] backdrop-blur dark:bg-[#0a0a0a]/70">
                <span className="text-muted-foreground">{t("chat.ttft")}</span>
                <span className="text-emerald-300/95">{streamMetrics.ttftMs == null ? "—" : `${streamMetrics.ttftMs}ms`}</span>
                <span className="text-border/50">|</span>
                <span className="text-muted-foreground">{t("chat.total")}</span>
                <span>{streamMetrics.totalMs}ms</span>
                <span className="text-border/50">|</span>
                <span className="text-muted-foreground">{t("chat.chars")}</span>
                <span>{streamMetrics.chars}</span>
                {charsPerSec != null ? (
                  <>
                    <span className="text-border/50">|</span>
                    <span className="text-muted-foreground">τ</span>
                    <span className="text-amber-200/90">{charsPerSec} c/s</span>
                  </>
                ) : null}
              </div>
            </div>
          </motion.div>
        ) : null}
      </AnimatePresence>

      {planHttpTerminalError ? (
        <div className="relative z-10 mx-auto max-h-[20dvh] w-full max-w-[1200px] overflow-y-auto px-4 pb-2">
          <div className="whitespace-pre-wrap rounded-sm border border-rose-500/40 bg-rose-950/50 px-3 py-2 font-mono text-[11px] leading-snug text-rose-100 backdrop-blur-sm">
            {planHttpTerminalError}
          </div>
        </div>
      ) : null}

      <div className="sk-split-pane flex min-h-0 min-w-0 flex-1 flex-col overflow-hidden md:flex-row">
        {isMobile && activeMobileTab === "canvas" ? (
          <div className="flex min-h-0 min-w-0 flex-1 flex-col overflow-hidden px-3 py-2 md:hidden">
            <ScholarCanvas className="h-full" highlightPulse={canvasHighlight} />
          </div>
        ) : null}

        {isMobile && activeMobileTab === "topology" ? (
          <div className="flex min-h-0 min-w-0 flex-1 flex-col overflow-hidden px-3 py-2 md:hidden">
            <TopologyView key={currentConversationId ?? "topology-mobile-tab"} fitPadding={0.1} />
          </div>
        ) : null}

        <div
          className={cn(
            "flex min-h-0 min-w-0 flex-1 flex-col overflow-hidden px-2 transition-all sm:px-4 duration-300 ease-out",
            showTopologyPanel && "lg:pr-2",
            isMobile && activeMobileTab !== "chat" && "hidden md:flex"
          )}
        >
          <div
            className={cn(
              "mx-auto flex h-full min-h-0 w-full min-w-0 flex-1 overflow-hidden transition-all duration-300 ease-out",
              canvasOpen && activeDocument
                ? "max-w-none lg:grid lg:grid-cols-[minmax(17rem,2fr)_minmax(0,3fr)] lg:gap-4"
                : "max-w-[1200px] flex flex-col"
            )}
          >
            <div className="relative flex min-h-0 min-w-0 flex-1 flex-col break-words">
          <div
            ref={scrollRef}
            className="flex-1 min-h-0 overflow-y-auto terminal-scrollbar px-2 py-3 sm:px-4 sm:py-6"
            aria-label="messages"
            onScroll={() => {
              const el = scrollRef.current
              if (!el) return
              const thresholdPx = 48
              const distanceToBottom = el.scrollHeight - el.scrollTop - el.clientHeight
              followBottomRef.current = distanceToBottom <= thresholdPx
              setShowScrollDown(distanceToBottom > 120)
            }}
          >
            <div className="space-y-3 pb-10">
              {!hasUserFacingMessages && !streaming ? (
                <div className="flex min-h-[40vh] items-center justify-center py-8">
                  <WelcomeEmptyState variant="chat" />
                </div>
              ) : null}
              {chatMessages.map((m) => {
                const isLiveAssistant = streaming && m.role === "assistant" && m.id === lastAssistantId
                const assistantDisplay = m.role === "assistant" ? displayMessageContent(m.content, t) : ""
                const showAcademicSkeleton =
                  isLiveAssistant &&
                  streaming &&
                  assistantDisplay.trim().length === 0 &&
                  (streamMetrics?.firstTokenAt == null || hasRunningWorkflow)
                return (
                  <motion.div
                    key={m.id}
                    layout
                    initial={{ opacity: 0, y: 6 }}
                    animate={{ opacity: 1, y: 0 }}
                    transition={{ type: "spring", stiffness: 420, damping: 32 }}
                    className={cn(
                      "group relative max-w-[860px] border px-4 py-3 text-sm leading-normal shadow-none",
                      m.role === "user" &&
                        "ml-auto rounded-sm border-sidebar-primary/35 bg-sidebar-primary/[0.08] font-sans",
                      m.role === "assistant" &&
                        cn(
                          "rounded-sm border-border/70 bg-card/35 font-sans",
                          "prose-invert [&_.sk-md-root]:text-[15px]",
                          isLiveAssistant && "sk-streaming-bubble border-emerald-500/20"
                        ),
                      m.role === "system" &&
                        "rounded-sm border-border/60 bg-muted/15 font-mono text-[12px] text-muted-foreground"
                    )}
                  >
                    {m.role === "system" ? (
                      m.citationBadge ? (
                        <div className="flex items-center gap-2.5 py-0.5">
                          <span className="inline-flex items-center gap-2 rounded-full border border-emerald-500/35 bg-emerald-500/10 px-3 py-1.5 font-sans text-[12px] font-medium text-emerald-200/95 shadow-[inset_0_1px_0_oklch(1_0_0/0.06)]">
                            <span aria-hidden className="text-base leading-none">
                              📚
                            </span>
                            {t("chat.citation.import.badge", { count: m.citationBadge.count })}
                          </span>
                        </div>
                      ) : (
                        <AcademicMarkdown
                          content={m.id === "sys-boot" ? t("chat.boot") : displayMessageContent(m.content, t)}
                          className="text-[12px]"
                          fallbackPrefix={t("chat.systemRenderFailed")}
                        />
                      )
                    ) : m.role === "user" ? (
                      <>
                        <div className="whitespace-pre-wrap pr-8">{displayMessageContent(m.content, t)}</div>
                        <div className="absolute right-2 top-2">
                          <MessageCopyButton content={displayMessageContent(m.content, t)} label={t("chat.copy")} onCopied={notifyCopied} />
                        </div>
                      </>

                    ) : showAcademicSkeleton ? (
                      <AcademicThinkingSkeleton />
                    ) : (
                      <motion.div
                        animate={isLiveAssistant ? { opacity: [0.88, 1] } : { opacity: 1 }}
                        transition={
                          isLiveAssistant
                            ? { duration: 1.1, repeat: Number.POSITIVE_INFINITY, ease: "easeInOut" }
                            : { duration: 0.2 }
                        }
                      >
                        {isLiveAssistant && streamMetrics?.active && traceOpen ? (
                          <div className="mb-3 rounded-sm border border-emerald-500/20 bg-background/30 p-3">
                            <div className="flex items-center justify-between gap-2">
                              <div className="font-mono text-[11px] font-semibold tracking-wide text-emerald-200/95">
                                {t("chat.traceTitle")}
                              </div>
                              <span
                                role="button"
                                tabIndex={0}
                                className="cursor-pointer rounded-sm border border-border/60 bg-background/40 px-2 py-1 font-mono text-[10px] text-muted-foreground outline-none hover:text-foreground focus-visible:ring-2 focus-visible:ring-ring/50"
                                onClick={() => setTraceOpen(false)}
                                onKeyDown={(e) => {
                                  if (e.key === "Enter" || e.key === " ") {
                                    e.preventDefault()
                                    setTraceOpen(false)
                                  }
                                }}
                              >
                                {t("chat.trace.collapse")}
                              </span>
                            </div>

                            <div className="mt-2 grid gap-2 md:grid-cols-2">
                              <div className="rounded-sm border border-border/50 bg-background/40 p-2">
                                <div className="font-mono text-[10px] uppercase tracking-wider text-muted-foreground">active node</div>
                                <div className="mt-1 text-[12px] leading-snug">
                                  {activeNode ? (
                                    <>
                                      <div className="font-mono text-[11px] text-foreground/90">{activeNode.title ?? activeNode.id}</div>
                                      <div className="mt-0.5 font-mono text-[10px] text-muted-foreground">
                                        {activeNode.provider}/{activeNode.type} · {activeNode.status}
                                      </div>
                                    </>
                                  ) : (
                                    <div className="font-mono text-[10px] text-muted-foreground">{t("chat.trace.waiting")}</div>
                                  )}
                                </div>
                              </div>

                              <div className="rounded-sm border border-border/50 bg-background/40 p-2">
                                <div className="font-mono text-[10px] uppercase tracking-wider text-muted-foreground">workflow</div>
                                <div className="mt-1 flex flex-wrap gap-1">
                                  {wfNodes.slice(0, 12).map((n) => (
                                    <span
                                      key={n.id}
                                      className={cn(
                                        "rounded-sm border px-1.5 py-0.5 font-mono text-[10px]",
                                        n.id === activeNodeId
                                          ? "border-emerald-500/35 bg-emerald-500/10 text-emerald-200"
                                          : n.status === "done"
                                            ? "border-emerald-500/20 bg-emerald-500/5 text-emerald-200/80"
                                            : n.status === "error"
                                              ? "border-rose-500/25 bg-rose-500/10 text-rose-100/90"
                                              : n.status === "running"
                                                ? "border-amber-500/25 bg-amber-500/10 text-amber-100/90"
                                                : "border-border/50 bg-background/30 text-muted-foreground"
                                      )}
                                    >
                                      {n.type}
                                    </span>
                                  ))}
                                </div>
                              </div>
                            </div>

                            <div className="mt-2 rounded-sm border border-border/50 bg-background/40 p-2">
                              <div className="flex items-center justify-between gap-2">
                                <div className="font-mono text-[10px] uppercase tracking-wider text-muted-foreground">
                                  live logs
                                </div>
                                <div className="font-mono text-[10px] text-muted-foreground">
                                  {activeNodeLogs.length > 0 ? `${activeNodeLogs.length} lines` : "—"}
                                </div>
                              </div>
                              {planHttpTerminalError ? (
                                <div className="mt-2 whitespace-pre-wrap rounded-sm border border-rose-500/35 bg-rose-500/10 px-2 py-2 font-mono text-[10px] leading-snug text-rose-200">
                                  {planHttpTerminalError}
                                </div>
                              ) : null}
                              {parallelPeerReview ? (
                                <div className="mt-2">
                                  <PeerReviewStreamPanels
                                    nodes={wfNodes}
                                    streamIds={["methodology_critic", "innovation_scout"]}
                                  />
                                </div>
                              ) : activeNodeLogs.length === 0 ? (
                                <div className="mt-1 font-mono text-[10px] text-muted-foreground">{t("chat.trace.noLogs")}</div>
                              ) : (
                                <div className="mt-1 max-h-[160px] overflow-auto whitespace-pre-wrap font-mono text-[10px] leading-snug text-muted-foreground sk-scrollbar">
                                  {activeNodeLogs.join("\n")}
                                </div>
                              )}
                            </div>
                          </div>
                        ) : null}
                        {isLiveAssistant &&
                        streamMetrics?.active &&
                        looksLikeWorkflowPlanJson(displayMessageContent(m.content, t)) &&
                        (wfIsPlannerOutput ||
                          (Boolean(activeNodeId) && wfNodes.some((n) => n.status === "running"))) ? (
                          <div className="mb-2 rounded-sm border border-amber-500/20 bg-amber-500/10 px-3 py-2 font-mono text-[12px] leading-relaxed text-amber-100/95">
                            {t("chat.workflowRunningPlaceholder" as LocaleKey)}
                          </div>
                        ) : (
                          <AssistantBubbleContent
                            content={displayMessageContent(m.content, t)}
                            fallbackPrefix={t("chat.replyRenderFailed")}
                            onViewInCanvas={() => void viewDocument(m.canvas?.documentId, m.canvas?.generatedVersion)}
                            onDownload={m.canvas && !localOnly ? () => void downloadSavedDocument(m.canvas!.documentId) : undefined}
                          />
                        )}
                        {m.role === "assistant" ? (
                          <>
                            <div className="absolute right-2 top-2 z-10 flex gap-1">
                              <MessageCopyButton
                                content={assistantCopyText(m.content)}
                                label={t("chat.copy")}
                                onCopied={notifyCopied}
                              />
                              {m.id === lastAssistantId && !streaming ? (
                                <button
                                  type="button"
                                  aria-label={t("chat.regenerate")}
                                  title={t("chat.regenerate")}
                                  onClick={() => onRegenerate()}
                                  className="inline-flex h-7 w-7 items-center justify-center rounded-md border border-border/50 bg-background/50 text-muted-foreground opacity-0 transition-opacity hover:bg-background/80 hover:text-foreground group-hover:opacity-100"
                                >
                                  <RotateCcw className="h-3.5 w-3.5" />
                                </button>
                              ) : null}
                            </div>
                            {m.citation && (
                              <p className={cn("mt-2 text-xs leading-relaxed text-muted-foreground",
                                (m.citation.unmatched || m.citation.appendixUnmatched) && "text-amber-700 dark:text-amber-400"
                              )} data-testid="citation-check">{citationLabel(m.citation, lang)}</p>
                            )}
                            <SourcesFoldout
                              sources={m.sources}
                              title={t("chat.sources")}
                              showText={t("chat.sources.show")}
                              hideText={t("chat.sources.hide")}
                            />
                          </>
                        ) : null}
                      </motion.div>
                    )}
                  </motion.div>
                )
              })}
              <div ref={bottomAnchorRef} />
            </div>
          </div>

          <AnimatePresence>
            {showScrollDown ? (
              <motion.div
                initial={{ opacity: 0, y: 8 }}
                animate={{ opacity: 1, y: 0 }}
                exit={{ opacity: 0, y: 8 }}
                className="pointer-events-none absolute bottom-28 right-6 z-10"
              >
                <Button
                  type="button"
                  size="sm"
                  variant="outline"
                  className="pointer-events-auto gap-2 rounded-full border-border/60 bg-background/90 font-mono text-[11px] shadow-lg backdrop-blur"
                  onClick={() => {
                    followBottomRef.current = true
                    scrollToBottom()
                    setShowScrollDown(false)
                  }}
                  aria-label={t("chat.scrollToBottom")}
                >
                  <ArrowDown className="h-3.5 w-3.5" />
                  {t("chat.scrollToBottom")}
                </Button>
              </motion.div>
            ) : null}
          </AnimatePresence>

          <div className="sk-composer shrink-0 border-t border-border/60 bg-background/80 pb-[max(0.75rem,env(safe-area-inset-bottom))] backdrop-blur-md dark:bg-[#0a0a0a]/80">
            <div className="mx-auto flex w-full max-w-[1200px] flex-col gap-2 px-0 py-3">
              {attachedReferences.length > 0 ? (
                <div className="px-0.5">
                  <span className="inline-flex items-center gap-2 rounded-full border border-emerald-500/35 bg-emerald-500/10 px-3 py-1.5 font-sans text-[12px] font-medium text-emerald-200/95 shadow-[inset_0_1px_0_oklch(1_0_0/0.06)]">
                    <span aria-hidden className="text-base leading-none">
                      📚
                    </span>
                    {t("chat.citation.import.badge", { count: attachedReferences.length })}
                    <button type="button" disabled={streaming} className="underline underline-offset-2"
                      onClick={() => useAgentStore.getState().actions.clearAttachedReferences()}>
                      {lang === "zh" ? "移除引用" : "Remove references"}
                    </button>
                  </span>
                </div>
              ) : null}
              <div className="sk-prompts flex items-center gap-1.5 overflow-x-auto px-0.5 sk-scrollbar-hide">
                <span className="shrink-0 font-mono text-[10px] text-muted-foreground">{t("chat.quickPrompts")}</span>
                {QUICK_PROMPTS.map((p) => (
                  <button
                    key={p.id}
                    type="button"
                    disabled={streaming}
                    className="shrink-0 rounded-full border border-border/60 bg-background/40 px-2.5 py-1.5 font-mono text-[10px] text-foreground/85 transition-colors hover:border-sidebar-primary/40 hover:bg-sidebar-primary/10 disabled:opacity-50"
                    onClick={() => {
                      setInput(p.prompt[lang])
                    }}
                  >
                    {p.label[lang]}
                  </button>
                ))}
              </div>
              <div className="sk-compose-row flex flex-wrap items-end gap-2">
                <ProjectLibrary />
                <input
                  ref={fileInputRef}
                  type="file"
                  accept=".txt,.md,.json,.csv,.ts,.tsx,.js,.jsx,.py,.bib,.tex,.yaml,.yml,.html,.css"
                  className="hidden"
                  onChange={(e) => void onFileSelected(e.target.files?.[0] ?? null)}
                />
                <input
                  ref={citationFileInputRef}
                  type="file"
                  accept=".bib,.ris,.txt"
                  className="hidden"
                  onChange={(e) => void onCitationFileSelected(e.target.files?.[0] ?? null)}
                />
                <Button
                  type="button"
                  variant="outline"
                  size="sm"
                  className="h-11 rounded-sm border-border/60 bg-background/40 font-mono text-[11px]"
                  onClick={onPickFile}
                  disabled={streaming}
                  aria-label={t("chat.upload.hint")}
                  title={t("chat.upload.hint")}
                >
                  <Paperclip className="h-4 w-4" />
                </Button>
                <Button
                  type="button"
                  variant="outline"
                  size="sm"
                  className="h-11 rounded-sm border-border/60 bg-background/40 font-mono text-[11px]"
                  onClick={onImportCitations}
                  disabled={streaming}
                  aria-label={t("chat.citation.import.hint")}
                  title={t("chat.citation.import.hint")}
                >
                  <Library className="h-4 w-4" />
                </Button>
                <Button
                  type="button"
                  variant="outline"
                  size="sm"
                  className="h-11 rounded-sm border-border/60 bg-background/40 font-mono text-[11px]"
                  onClick={() => void onImportDoi()}
                  disabled={streaming || localOnly}
                  aria-label={t("chat.doi.hint")}
                  title={t("chat.doi.hint")}
                >
                  <Link2 className="h-4 w-4" />
                </Button>
                <div className="sk-compose-field min-w-0 flex-1">
                  <div className="rounded-sm border border-border/60 bg-background/40 px-3 py-2 focus-within:border-sidebar-primary">
                    <textarea
                      value={input}
                      onChange={(e) => setInput(e.target.value)}
                      onKeyDown={(e) => {
                        const native = e.nativeEvent as unknown as { isComposing?: boolean; keyCode?: number }
                        if (native?.isComposing || native?.keyCode === 229) return

                        // Enter 发送；Shift+Enter 换行。保留 Ctrl/Cmd+Enter 兼容旧习惯。
                        if (e.key === "Enter" && !e.shiftKey) {
                          const isHotkey = e.metaKey || e.ctrlKey
                          const isPlainEnter = !e.metaKey && !e.ctrlKey && !e.altKey
                          if (isHotkey || isPlainEnter) {
                            e.preventDefault()
                            onSend()
                          }
                        }
                      }}
                      placeholder={t("chat.input.placeholder")}
                      aria-label={t("chat.input.placeholder")}
                      className="block h-[44px] w-full resize-none bg-transparent font-mono text-[16px] leading-[22px] outline-none placeholder:text-muted-foreground"
                    />
                    <div className="sk-hotkeys mt-2 font-mono text-[10px] text-muted-foreground">
                      <span>{hotkeysHint}</span>
                    </div>
                  </div>
                </div>
                {retryState ? (
                  <div className="order-first flex w-full flex-wrap items-center justify-end gap-1">
                    <Button
                      type="button"
                      variant="outline"
                      className="h-11 rounded-sm border-border/60 bg-background/40 font-mono text-[11px]"
                      onClick={() => {
                        if (retryState.kind === "replan") {
                          planRetryMessageRef.current = t("chat.replanPlanRetryHint" as LocaleKey)
                        }
                        void onSend(retryState.text)
                      }}
                      disabled={streaming}
                      aria-label={retryState.kind === "replan" ? "replan" : "retry"}
                    >
                      {retryState.kind === "replan" ? t("chat.replan") : t("chat.retryManual")}
                    </Button>
                    {retryState.kind === "replan" ? (
                      <div className="max-w-[240px] text-right font-mono text-[10px] text-muted-foreground">{t("chat.planParseHint")}</div>
                    ) : (
                      <div className="max-w-[240px] truncate text-right font-mono text-[10px] text-muted-foreground" title={retryState.error}>
                        {t("chat.planFailed", { error: retryState.error })}
                      </div>
                    )}
                  </div>
                ) : null}
                <Button
                  onClick={() => (streaming ? stopGeneration() : void onSend())}
                  className={cn("sk-send ml-auto h-11 gap-2 rounded-sm font-mono", streaming && "border-rose-500/40 bg-rose-500/15 hover:bg-rose-500/25")}
                  variant={streaming ? "outline" : "default"}
                  disabled={!streaming && (!ready || !input.trim() || (!localOnly && !!blockedUntil))}
                  aria-label={streaming ? "stop" : "send"}
                >
                  {streaming ? (
                    <>
                      <span>{t("chat.stop")}</span>
                      <Square className="h-4 w-4 fill-current" />
                    </>
                  ) : (
                    <>
                      <span>{t("chat.send")}</span>
                      <ArrowUp className="h-4 w-4" />
                    </>
                  )}
                </Button>
              </div>
            </div>
          </div>
        </div>

        {showDesktopPanels && hasCanvas ? (
          <aside className="hidden h-full min-h-0 min-w-0 flex-col overflow-hidden break-words py-6 lg:flex">
            <ScholarCanvas className="h-full" highlightPulse={canvasHighlight} />
          </aside>
        ) : null}
          </div>
        </div>

        {showDesktopPanels && showTopologyPanel ? (
          <aside
            aria-label="Agent topology"
            className="hidden h-full min-h-0 w-96 min-w-0 shrink flex-col overflow-hidden break-words border-l border-border/60 bg-background/40 py-4 pl-4 pr-3 lg:flex lg:max-w-[min(24rem,34vw)]"
          >
            <div className="mb-2 flex shrink-0 items-center justify-between gap-2 pr-1">
              <div className="font-mono text-[11px] font-semibold uppercase tracking-wider text-muted-foreground">
                Agent Topology
              </div>
              <Button
                variant="outline"
                size="sm"
                className="h-8 rounded-sm border-border/60 bg-background/40 font-mono text-[11px]"
                onClick={() => setTopologyOpen(false)}
              >
                {t("chat.trace.collapse")}
              </Button>
            </div>
            <div className="min-h-0 flex-1 overflow-hidden">
              <TopologyView key={currentConversationId ?? "topology"} />
            </div>
          </aside>
        ) : null}
      </div>

      <TopologyMobileDrawer
        open={isTablet && showTopologyPanel}
        onClose={() => setTopologyOpen(false)}
        conversationId={currentConversationId}
      />
      {isTablet && hasCanvas && <ScholarCanvasMobileDrawer highlightPulse={canvasHighlight} />}
    </div>
  )
})
