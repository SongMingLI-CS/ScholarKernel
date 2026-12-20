"use client"

import { useEffect, useState } from "react"
import { apiFetch } from "@/lib/api-fetch"
import { browserOperationId } from "@/lib/browser-uuid"
import { createDocument } from "@/lib/conversation-api"
import type { RevisionReview } from "@/lib/collaboration/revision-health"
import type { ScholarDocument } from "@/lib/db-types"
import { Button } from "./ui/button"
import { WorkspaceDialog } from "./workspace-dialog"

const labels = {
  plain: ["可按版本保存正文", "Plain document"],
  collaborative: ["已有协作快照，请通过协同编辑修改原稿", "Open the original in collaboration mode"],
  version_gap: ["主表与最新修订的版本不一致", "The document and revision versions differ"],
  content_mismatch: ["版本相同，正文不同", "The same version has different text"],
  missing_snapshot: ["历史中已有协作快照，最新修订缺少快照", "The latest revision is missing its collaboration snapshot"],
}

type Props = { doc: ScholarDocument; zh: boolean }

function Review({ doc, zh, close }: Props & { close: () => void }) {
  const [review, setReview] = useState<RevisionReview>()
  const [notice, setNotice] = useState("")
  const [saving, setSaving] = useState(false)
  const [copies, setCopies] = useState<{ main?: string; revision?: string }>({})
  const [operation] = useState(browserOperationId)

  useEffect(() => {
    const controller = new AbortController()
    const path = `/api/conversations/${encodeURIComponent(doc.conversationId)}/documents/${encodeURIComponent(doc.id)}?review=1`
    void apiFetch<RevisionReview>(path, {
      cache: "no-store", signal: AbortSignal.any([controller.signal, AbortSignal.timeout(15_000)]),
    }).then(data => {
      if (!controller.signal.aborted) setReview(data)
    }).catch(() => {
      if (!controller.signal.aborted) setNotice(zh ? "无法读取，请核对权限后再试。" : "Cannot read. Check access and try again.")
    })
    return () => controller.abort()
  }, [doc.conversationId, doc.id, zh])

  async function copy(source: "main" | "revision") {
    if (!review || saving || copies[source]) return
    const revision = source === "revision"
    const content = revision ? review.revisionContent : review.content
    const version = revision ? review.revisionVersion : review.version
    if (content === null || version === null) return
    setSaving(true)
    setNotice("")
    try {
      const saved = revision && review.snapshot
        ? await apiFetch<{ id: string }>(`/api/collaboration/${encodeURIComponent(doc.id)}/copy`, {
          method: "POST", body: JSON.stringify({ version, draftId: operation }), signal: AbortSignal.timeout(20_000),
        })
        : await createDocument(doc.conversationId, {
          title: doc.title.slice(0, 450) + ` (${source} v${version})`, content, clientDraftId: `review-${source}-${operation}`,
        })
      setCopies(old => ({ ...old, [source]: saved.id.slice(-6) }))
    } catch {
      setNotice(zh ? "未确认另存。请先核对会话文稿，可在本窗口重试。" : "Copy unconfirmed. Check documents before retrying in this window.")
    } finally { setSaving(false) }
  }

  const title = zh ? "核对修订" : "Compare revisions"
  const entry = (source: "main" | "revision", label: string, version: number, content: string) =>
    <section className="min-w-0 space-y-2">
      <h3 className="font-medium">{label} · v{version}</h3>
      <pre className="max-h-[40dvh] overflow-auto rounded border p-3 text-sm whitespace-pre-wrap [overflow-wrap:anywhere]">{content}</pre>
      <Button variant="outline" className="h-11" disabled={saving || !!copies[source]} onClick={() => void copy(source)}>
        {copies[source] ? (zh ? "已另存" : "Copied") + " · " + copies[source] : (zh ? "另存" : "Copy") + " " + label}
      </Button>
    </section>

  return <WorkspaceDialog label={title} onDismiss={close}
    className="m-auto max-h-[92dvh] w-[min(94vw,60rem)] overflow-auto overscroll-contain rounded-lg border bg-background text-foreground shadow-xl backdrop:bg-black/60">
    <div className="space-y-4 px-4 pb-5">
      <header className="sticky top-0 flex items-center justify-between gap-2 border-b bg-background py-2">
        <strong>{title}</strong><Button className="h-11" variant="outline" onClick={close}>{zh ? "关闭" : "Close"}</Button>
      </header>
      {review && <>
        <p className="text-sm">{labels[review.mode][zh ? 0 : 1]}</p>
        <p className="text-sm text-muted-foreground">
          {zh ? "只显示本次读取的服务器正文，不含未保存的编辑。副本在会话文稿中，不继承授权。" :
            "Server text at the time of this check. Unsaved edits are excluded. Copies are private to this conversation."}
          {review.snapshot && (zh ? "另存修订保留协作快照，另存主表仅保留正文。" :
            "Only the revision copy includes the collaboration snapshot.")}
        </p>
        <div className="grid gap-4 md:grid-cols-2">
          {entry("main", zh ? "主表正文" : "Document", review.version, review.content)}
          {review.revisionVersion !== null && review.revisionContent !== null
            ? entry("revision", zh ? "最新修订" : "Latest revision", review.revisionVersion, review.revisionContent)
            : <p>{zh ? "尚无修订记录" : "No revision history"}</p>}
        </div>
      </>}
      <p role="status">{notice || (!review || saving ? (zh ? "处理中…" : "Working…") : "")}</p>
    </div>
  </WorkspaceDialog>
}

export function CanvasRevisionReview({ doc, zh }: Props) {
  const [open, setOpen] = useState(false)
  return <>
    <button type="button" className="min-h-7 underline" aria-haspopup="dialog" onClick={() => setOpen(true)}>
      {zh ? "核对修订" : "Compare revisions"}
    </button>
    {open && <Review doc={doc} zh={zh} close={() => setOpen(false)} />}
  </>
}
