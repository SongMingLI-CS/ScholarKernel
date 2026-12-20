"use client"

import { memo, useCallback, useMemo, useState } from "react"
import { BookOpen, Download, FileText, X } from "lucide-react"
import { WorkspaceDialog } from "./workspace-dialog"

import { CanvasRevisionReview } from "./canvas-revision-review"
import { CanvasEditor } from "@/components/canvas-editor"
import { ActionTabBar } from "@/components/action-tab-bar"
import { WelcomeEmptyState } from "@/components/welcome-empty-state"
import { Button } from "@/components/ui/button"
import { downloadMarkdownAsDocx } from "@/lib/export-utils"
import { downloadTextFile, sanitizeExportFilename } from "@/lib/conversation-utils"
import { gatherExportMetadataFromStore, prependExportMetadata } from "@/lib/export-metadata"
import {
  extractReferencesFromMarkdown,
  serializeReferencesAsBibTeX,
  serializeReferencesAsRIS,
} from "@/lib/utils/citation-parser"
import { useT } from "@/lib/locales"
import { cn } from "@/lib/utils"
import { selectReferences, useAgentStore } from "@/store/useAgentStore"

export const ScholarCanvas = memo(function ScholarCanvas({
  className,
  highlightPulse = false,
}: {
  className?: string
  highlightPulse?: boolean
}) {
  const t = useT()
  const doc = useAgentStore((s) => s.canvas.activeDocument)
  const closeCanvas = useAgentStore((s) => s.actions.closeCanvas)
  const updateCanvasContent = useAgentStore((s) => s.actions.updateCanvasContent)
  const pushToast = useAgentStore((s) => s.actions.pushToast)
  const { savePhase, generatedVersion, server, preview } = useAgentStore(s => s.canvas)
  const zh = useAgentStore(s => s.settings.lang === "zh")
  const localOnly = useAgentStore(s => s.settings.behavior.localOnly)
  const actions = useAgentStore(s => s.actions)
  const statuses = {
    queued: zh ? "待保存" : "Pending", saving: zh ? "保存中" : "Saving", saved: zh ? "已确认" : "Confirmed",
    failed: zh ? "尚未确认，请重试或下载" : "Unconfirmed, retry or download",
    conflict: zh ? "版本冲突，已保留本地稿" : "Conflict, draft kept",
    collaboration: zh ? "需要协作编辑，请另存或下载" : "Collaboration required, copy or download",
    review: zh ? "旧修订需核对，已保留本地稿" : "Review prior revisions, draft kept",
    unauthorized: zh ? "无写入权限，请先下载" : "Write unavailable, download draft",
  }
  const [exporting, setExporting] = useState(false)

  const buildCanvasExportMeta = useCallback(() => {
    const st = useAgentStore.getState()
    return gatherExportMetadataFromStore(
      {
        providers: st.providers,
        inference: st.inference,
        workflow: st.workflow,
        chat: st.chat,
        canvas: st.canvas,
        settings: st.settings,
      },
      { documentUpdatedAt: doc?.updatedAt ?? null }
    )
  }, [doc?.updatedAt])

  const onExportMd = useCallback(() => {
    if (!doc?.content.trim()) return
    const st = useAgentStore.getState()
    const meta = buildCanvasExportMeta()
    const md = prependExportMetadata(doc.content, meta, st.settings.lang)
    downloadTextFile(sanitizeExportFilename(doc.title), md)
  }, [buildCanvasExportMeta, doc])

  const onExportDoc = useCallback(async () => {
    if (!doc?.content.trim()) return
    setExporting(true)
    try {
      const st = useAgentStore.getState()
      const meta = buildCanvasExportMeta()
      const base = sanitizeExportFilename(doc.title).replace(/\.md$/i, "")
      await downloadMarkdownAsDocx(`${base}.docx`, doc.title, doc.content, meta, st.settings.lang)
    } catch (e) {
      console.error("[canvas export docx]", e)
    } finally {
      setExporting(false)
    }
  }, [buildCanvasExportMeta, doc])

  const onEditorChange = useCallback(
    (markdown: string) => {
      if (doc) updateCanvasContent(markdown, doc.id)
    },
    [updateCanvasContent, doc]
  )

  const gatherCanvasReferences = useCallback(() => {
    if (!doc?.content.trim()) return []
    const fromMd = extractReferencesFromMarkdown(doc.content)
    if (fromMd.length) return fromMd
    const st = useAgentStore.getState()
    return selectReferences(st)
  }, [doc?.content])

  const onExportCanvasBibTeX = useCallback(() => {
    const refs = gatherCanvasReferences()
    if (!refs.length) {
      pushToast({ messageKey: "chat.canvas.exportCitations.empty", variant: "error", ttlMs: 3200 })
      return
    }
    const base = sanitizeExportFilename(doc?.title ?? "references").replace(/\.md$/i, "")
    downloadTextFile(`${base}.bib`, serializeReferencesAsBibTeX(refs), "application/x-bibtex;charset=utf-8")
    pushToast({ messageKey: "chat.canvas.exportCitations.done", variant: "success", ttlMs: 2400 })
  }, [doc?.title, gatherCanvasReferences, pushToast])

  const onExportCanvasRIS = useCallback(() => {
    const refs = gatherCanvasReferences()
    if (!refs.length) {
      pushToast({ messageKey: "chat.canvas.exportCitations.empty", variant: "error", ttlMs: 3200 })
      return
    }
    const base = sanitizeExportFilename(doc?.title ?? "references").replace(/\.md$/i, "")
    downloadTextFile(`${base}.ris`, serializeReferencesAsRIS(refs), "application/x-research-info-systems;charset=utf-8")
    pushToast({ messageKey: "chat.canvas.exportCitations.done", variant: "success", ttlMs: 2400 })
  }, [doc?.title, gatherCanvasReferences, pushToast])

  const canvasExportGroups = useMemo(
    () => [
      {
        id: "export",
        label: t("actionTabs.export"),
        items: [
          {
            id: "md",
            label: t("chat.canvas.exportMd"),
            icon: <Download className="h-3.5 w-3.5" />,
            onClick: onExportMd,
            disabled: !doc?.content.trim(),
          },
          {
            id: "doc",
            label: t("chat.canvas.exportDoc"),
            icon: <FileText className="h-3.5 w-3.5" />,
            onClick: () => void onExportDoc(),
            disabled: !doc?.content.trim() || exporting,
          },
          {
            id: "bibtex",
            label: t("chat.canvas.exportBibtex"),
            icon: <BookOpen className="h-3.5 w-3.5" />,
            onClick: onExportCanvasBibTeX,
            disabled: !doc?.content.trim(),
          },
          {
            id: "ris",
            label: t("chat.canvas.exportRis"),
            icon: <BookOpen className="h-3.5 w-3.5" />,
            onClick: onExportCanvasRIS,
            disabled: !doc?.content.trim(),
          },
        ],
      },
    ],
    [doc?.content, exporting, onExportCanvasBibTeX, onExportCanvasRIS, onExportDoc, onExportMd, t]
  )

  if (!doc) return null

  return (
    <div
      className={cn(
        "flex h-full min-h-0 flex-col overflow-hidden rounded-sm border border-border/60 bg-card/20 shadow-[inset_0_1px_0_oklch(1_0_0/0.04)]",
        highlightPulse && "sk-canvas-panel-highlight ring-2 ring-emerald-400/40",
        className
      )}
    >
      <header className="sk-workspace-header flex shrink-0 items-center justify-between gap-2 border-b border-border/60 bg-background/70 px-3 py-2 backdrop-blur-md">
        <div className="min-w-0 flex-1">
          <div className="font-mono text-[10px] uppercase tracking-wider text-muted-foreground">{t("chat.canvas.title")}</div>
          <h2 title={doc.title} className="truncate font-sans text-base font-semibold leading-snug text-foreground/95">{doc.title}</h2>
        </div>
        <div className="flex shrink-0 items-center gap-1.5">
          <ActionTabBar groups={canvasExportGroups} size="xs" className="items-end"
            compactLabel={t("actionTabs.export")} closeLabel={zh ? "关闭" : "Close"} />
          <Button
            type="button"
            variant="ghost"
            size="icon-sm"
            className="size-11 rounded-sm"
            aria-label={t("chat.canvas.close")}
            onClick={closeCanvas}
          >
            <X className="h-4 w-4" />
          </Button>
        </div>
      </header>
      <div className="flex max-h-[30dvh] shrink-0 flex-wrap items-center gap-2 overflow-y-auto border-b px-3 py-1.5 text-xs" role="status">
        {doc.id.startsWith("local-") ? (zh ? "内存草稿" : "Memory draft") : `v${doc.version}`}
        {generatedVersion && generatedVersion !== doc.version && <span>{zh ? "生成时" : "Generated at"} v{generatedVersion}</span>}
        {preview && <span>{zh ? "生成预览，尚未确认" : "Unconfirmed preview"}</span>}
        {!localOnly && !doc.id.startsWith("local-") && doc.conversationId &&
          <CanvasRevisionReview key={doc.id} doc={doc} zh={zh} />}
        {savePhase && <strong>{statuses[savePhase]}</strong>}
        {savePhase === "failed" && <Button size="sm" onClick={actions.retryCanvas}>{zh ? "重试" : "Retry"}</Button>}
        {(savePhase === "conflict" || savePhase === "collaboration" || savePhase === "review") &&
          <Button size="sm" onClick={actions.copyCanvas}>{zh ? "另存副本" : "Save a copy"}</Button>}
        {server && <details className="w-full">
          <summary>{zh ? "对照服务器稿" : "Compare server draft"} v{server.version}</summary>
          <pre className="max-h-40 overflow-auto whitespace-pre-wrap">{server.content}</pre>
          <Button size="sm" onClick={() => {
            if (window.confirm(zh ? "舍弃当前草稿并采用服务器稿？" : "Discard this draft and load the server copy?")) actions.useServerCanvas()
          }}>{zh ? "采用服务器稿" : "Load server copy"}</Button>
        </details>}
      </div>

      <div
        data-testid="scholar-canvas-scroll"
        className="min-h-0 flex-1 overflow-y-auto sk-scrollbar px-3 py-3 pb-[max(1rem,env(safe-area-inset-bottom))] sm:px-5 sm:py-5"
      >
        {doc.content.trim() || doc.id ? (
          <CanvasEditor
            key={doc.id}
            docId={doc.id}
            content={doc.content}
            onChange={onEditorChange}
            documentTitle={doc.title}
            placeholder={t("chat.canvas.empty")}
            className="text-[15px] leading-7"
          />
        ) : (
          <div className="flex min-h-[280px] items-center justify-center">
            <WelcomeEmptyState variant="canvas" />
          </div>
        )}
      </div>
    </div>
  )
})

/** Tablet drawer for Scholar Canvas (md–lg, not phone tabs). */
export const ScholarCanvasMobileDrawer = memo(function ScholarCanvasMobileDrawer({
  highlightPulse = false,
}: {
  highlightPulse?: boolean
}) {
  const closeCanvas = useAgentStore((s) => s.actions.closeCanvas)
  const t = useT()
  return (
    <WorkspaceDialog label={t("chat.canvas.title")} onDismiss={closeCanvas}
      className="fixed inset-x-0 bottom-0 top-12 m-0 h-[calc(100dvh-3rem)] max-h-none w-full max-w-none overflow-hidden bg-background p-0 text-foreground backdrop:bg-black/60">
      <ScholarCanvas className="h-full rounded-none border-0" highlightPulse={highlightPulse} />
    </WorkspaceDialog>
  )
})
