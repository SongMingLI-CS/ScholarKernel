"use client"

import { useEffect, useState, useRef, useCallback } from "react"
import { useAgentStore } from "@/store/useAgentStore"
import { useLibrary } from "@/store/library"
import { validBox } from "@/lib/document/parse-limits"
import { apiFetch, ApiResponseError } from "@/lib/api-fetch"
import { appPath } from "@/lib/app-path"
import type { LibraryHit } from "@/lib/retrieval/hybrid-search"
import { comparisonFields, comparisonLabels, comparisonTable, quoteLocation } from "@/lib/retrieval/comparison"
import { WorkspaceDialog } from "./workspace-dialog"
import { Button } from "./ui/button"

type Project = { id: string; name: string }

function Passage({ url }: { url: string }) {
  const canvas = useRef<HTMLCanvasElement>(null)
  const [text, setText] = useState("正在读取原文…")
  useEffect(() => {
    const abort = new AbortController()
    let cleanup: (() => void) | undefined
    async function load() {
      const response = await fetch(url + "&metadata=1", { signal: abort.signal })
      if (!response.ok) throw new Error()
      if (!response.headers.get("Content-Type")?.includes("json")) return setText(await response.text())
      const { page, pageBasis, bbox, text } = await response.json()
      if (abort.signal.aborted) return
      const exact = pageBasis === "pdfjs" || pageBasis === "external"
      if (!Number.isSafeInteger(page) || page < 1 || (!exact && pageBasis !== "estimated" && pageBasis !== "line_match")) {
        setText("页码未知 · " + text)
        return
      }
      setText((exact ? "第 " : "约第 ") + page + " 页 · " + text)
      const pdf = await import("pdfjs-dist")
      pdf.GlobalWorkerOptions.workerSrc = new URL("pdfjs-dist/build/pdf.worker.min.mjs", import.meta.url).toString()
      if (abort.signal.aborted) return
      const task = pdf.getDocument(url)
      cleanup = () => { void task.destroy() }
      const pdfDoc = await task.promise
      if (page > pdfDoc.numPages) { setText("页码不可用 · " + text); return }
      const sheet = await pdfDoc.getPage(page)
      const element = canvas.current
      if (!element || abort.signal.aborted) return
      const viewport = sheet.getViewport({ scale: 1.5 })
      element.width = viewport.width
      element.height = viewport.height
      await sheet.render({ canvas: element, viewport }).promise
      const ctx = element.getContext("2d")
      if (!ctx || !exact || !validBox(bbox)) return
      const [x, y, right, bottom] = bbox
      ctx.fillStyle = "rgba(255,202,0,.38)"
      ctx.fillRect(x * element.width, y * element.height, (right - x) * element.width, (bottom - y) * element.height)
    }
    void load().catch(() => { if (!abort.signal.aborted) setText(old => old === "正在读取原文…" ? "无法显示原文预览" : old + "（页面图像不可用）") })
    return () => { abort.abort(); cleanup?.() }
  }, [url])
  return <><canvas className="w-full" ref={canvas} height={0} /><p className="whitespace-pre-wrap">{text}</p></>
}

type LibraryPage = {
  items: { id: string; title: string; status: string; updatedAt: string; generation: number; retryAt: string | null
    canRetry: boolean; canConfirm: boolean; errorCode: string | null }[]
  counts: Record<string, number>; nextCursor: string | null; maxJsonBytes: number; fileHosting: boolean
}
const labels: Record<string, string> = {
  uploading: "待确认", queued: "已排队", processing: "处理中", ready: "可检索", failed: "失败",
}

function LibraryStatus({ projectId, refreshNo, action, onLimits, busy }: {
  projectId: string; refreshNo: number; action: (id: string, generation: number) => void
  onLimits: (limits: Pick<LibraryPage, "maxJsonBytes" | "fileHosting">) => void; busy: boolean
}) {
  const [page, setPage] = useState<LibraryPage>()
  const [cursor, setCursor] = useState("")
  const [filter, setFilter] = useState("")
  const [error, setError] = useState("")
  const [request, setRequest] = useState(0)
  const blockedUntil = useRef(0)
  useEffect(() => {
    let timer: ReturnType<typeof setTimeout> | undefined
    let controller: AbortController | undefined
    let inactive = false
    let fails = 0
    async function refresh() {
      clearTimeout(timer)
      controller?.abort()
      if (inactive || document.hidden || useAgentStore.getState().settings.behavior.localOnly) return
      const cooldown = blockedUntil.current - Date.now()
      if (cooldown > 0) {
        timer = setTimeout(refresh, Math.min(2_147_483_647, cooldown))
        return
      }
      controller = new AbortController()
      const signal = controller.signal
      const params = new URLSearchParams({ projectId, cursor, status: filter })
      try {
        const result = await apiFetch<LibraryPage>("/api/documents?" + params, { signal, cache: "no-store" })
        if (signal.aborted || inactive) return
        setPage(result)
        onLimits({ maxJsonBytes: result.maxJsonBytes, fileHosting: result.fileHosting })
        setError("")
        fails = 0
        if (result.items.some(row => row.status === "queued" || row.status === "processing")) {
          timer = setTimeout(refresh, 5000 + Math.random() * 1500)
        }
      } catch (e) {
        if (signal.aborted || inactive) return
        setError("状态暂不可用，请稍后刷新。")
        if (e instanceof ApiResponseError && [403, 404].includes(e.status)) { setPage(undefined); return }
        if (e instanceof Error && "status" in e && e.status === 401) return
        const delay = e instanceof ApiResponseError && e.retryAfterMs ? e.retryAfterMs : Math.min(60000, 3000 * 2 ** fails++)
        const wait = delay + Math.random() * 1200
        blockedUntil.current = Date.now() + wait
        timer = setTimeout(refresh, Math.min(2_147_483_647, wait))
      }
    }
    document.addEventListener("visibilitychange", refresh)
    void refresh()
    return () => {
      inactive = true
      document.removeEventListener("visibilitychange", refresh)
      clearTimeout(timer)
      controller?.abort()
    }
  }, [projectId, cursor, filter, refreshNo, request, onLimits])
  return <section className="space-y-2 rounded border p-3">
    <div className="flex flex-wrap items-center gap-2">
      <strong>入库状态</strong>
      <select className="rounded border bg-background" value={filter} onChange={e => {
        setPage(undefined); setCursor(""); setFilter(e.target.value)
      }}>
        <option value="">全部</option>
        {Object.entries(labels).map(([key, label]) => <option key={key} value={key}>{label} {page?.counts[key] ?? 0}</option>)}
      </select>
      <Button size="sm" variant="outline" onClick={() => setRequest(n => n + 1)}>刷新</Button>
    </div>
    {error && <p role="alert">{error}</p>}
    {page && <p>可检索 {page.counts.ready ?? 0} · 正在处理 {(page.counts.processing ?? 0) + (page.counts.queued ?? 0)} · 待确认 {page.counts.uploading ?? 0}</p>}
    <ul className="max-h-60 divide-y overflow-auto">
      {page?.items.map(row => <li key={row.id} className="space-y-1 break-words py-2">
        <strong>{row.title}</strong> · {labels[row.status]} · 第 {row.generation + 1} 轮
        {row.retryAt && <div>下次自动重试 {new Date(row.retryAt).toLocaleString()}</div>}
        {row.errorCode === "invalid_source" ? <p>文件无效或超过解析限额，请重新选择资料。</p> :
          row.errorCode === "policy_changed" ? <p>项目权限已变化，下一轮将重新检查处理方式。</p> :
          row.errorCode && <p>上次处理未完成 · {row.errorCode}</p>}
        {(row.canConfirm || row.canRetry) && <Button size="sm" variant="outline" disabled={busy}
          onClick={() => { if (row.canConfirm || window.confirm("重新处理可能产生外部调用费用。继续吗？")) action(row.id, row.generation) }}>
          {row.canConfirm ? "确认已上传的对象" : "重试入库"}</Button>}
      </li>)}
    </ul>
    {cursor && <button className="underline" onClick={() => { setPage(undefined); setCursor("") }}>首页</button>}
    {page?.nextCursor && <button className="ml-2 underline" onClick={() => { setCursor(page.nextCursor!); setPage(undefined) }}>下一页</button>}
  </section>
}

export function ProjectLibrary() {
  const conversation = useAgentStore(s => s.conversations.currentId)
  const request = useAgentStore(s => s.conversations.requestNo)
  const localOnly = useAgentStore(s => s.settings.behavior.localOnly)
  const projectId = useLibrary(s => s.projects[conversation ?? ""])
  if (localOnly) return <span className="text-xs text-muted-foreground">本轮不检索项目</span>
  return <LibraryPanel key={request} conversation={conversation} projectId={projectId} />
}

function LibraryPanel({ conversation, projectId }: { conversation: string | null; projectId?: string }) {
  const [open, setOpen] = useState(false)
  const [preview, setPreview] = useState("")
  const [projects, setProjects] = useState<Project[]>([])
  const [query, setQuery] = useState("")
  const [search, setSearch] = useState<{ projectId: string; query: string; hits: LibraryHit[] }>()
  const results = projectId && search?.projectId === projectId ? search.hits : []
  const [notice, setNotice] = useState("")
  const [busy, setBusy] = useState(false)
  const [refreshNo, setRefreshNo] = useState(0)
  const [limits, setLimits] = useState<Pick<LibraryPage, "maxJsonBytes" | "fileHosting">>()
  const seq = useRef(0)
  const abort = useRef<AbortController | null>(null)
  const reset = useCallback(() => {
    seq.current++
    abort.current?.abort()
    setBusy(false)
    setPreview("")
    setSearch(undefined)
    setNotice("")
    setQuery("")
    setLimits(undefined)
  }, [])
  const close = () => { reset(); setOpen(false) }
  const select = (id?: string, title?: string) => {
    reset()
    useLibrary.getState().select(conversation, id, title ?? projects.find(p => p.id === id)?.name)
  }
  useEffect(() => {
    const invalidate = () => { seq.current++; abort.current?.abort() }
    const unsubscribe = useLibrary.subscribe((now, prev) => {
      if (now.projects[conversation ?? ""] !== prev.projects[conversation ?? ""]) reset()
    })
    function click(event: MouseEvent) {
      const link = event.target instanceof Element ? event.target.closest("a") : null
      if (!link || link.origin !== location.origin || !link.pathname.startsWith(appPath("/api/documents/")) ||
        !link.pathname.endsWith("/preview") || !new URL(link.href).searchParams.has("chunkId")) return
      event.preventDefault()
      if (useAgentStore.getState().settings.behavior.localOnly) return
      reset()
      setPreview(link.href)
      setOpen(true)
    }
    document.addEventListener("click", click, true)
    return () => { invalidate(); unsubscribe(); document.removeEventListener("click", click, true) }
  }, [conversation, reset])
  async function perform(action: (signal: AbortSignal, check: () => void) => Promise<void>) {
    const n = ++seq.current
    abort.current?.abort()
    const controller = new AbortController()
    abort.current = controller
    const current = () => n === seq.current && !controller.signal.aborted &&
      !useAgentStore.getState().settings.behavior.localOnly && useAgentStore.getState().conversations.currentId === conversation &&
      useLibrary.getState().projects[conversation ?? ""] === projectId
    const check = () => { if (!current()) throw new DOMException("Cancelled", "AbortError") }
    if (!current()) return
    setBusy(true)
    setNotice("")
    try { await action(controller.signal, check) }
    catch (error) {
      if (current()) setNotice(error instanceof ApiResponseError && error.code === "GENERATION_CHANGED"
        ? "入库轮次已变化，请核对最新状态后再操作。"
        : error instanceof ApiResponseError && error.status === 409
        ? "对象暂不可用，请稍后再次确认，无需重复上传。"
        : error instanceof ApiResponseError && error.status === 400 ? "格式或文件长度不符，请重新选择文件。"
        : error instanceof ApiResponseError && error.status === 403 ? "当前权限不允许这项操作。"
        : error instanceof ApiResponseError && error.status === 422 ? "资料无效或超过处理限额，请重新选择资料。"
        : "请求未确认。请先查看入库状态，再决定是否重试。")
    } finally {
      if (current()) { setBusy(false); setRefreshNo(n => n + 1) }
    }
  }
  const post = <T,>(path: string, body: object, signal: AbortSignal) => {
    signal.throwIfAborted()
    if (useAgentStore.getState().settings.behavior.localOnly) throw new Error("MemoryOnly")
    return apiFetch<T>("/api/documents/" + path, { method: "POST", body: JSON.stringify(body), signal })
  }
  const refresh = async (signal: AbortSignal, check: () => void) => {
    const data = await apiFetch<{ projects: Project[] }>("/api/documents/projects", { signal })
    check()
    setProjects(data.projects)
  }
  async function bibliography(text: string, signal: AbortSignal, check: () => void) {
    check()
    const payload = { projectId, bibliography: text }
    if (!limits || new TextEncoder().encode(JSON.stringify(payload)).byteLength > limits.maxJsonBytes) {
      return setNotice("请等待限额加载，或选择较小的完整题录文件。")
    }
    const data = await post<{ inserted: number; alreadyPresent: number; distinctValid: number }>("ingest", payload, signal)
    check()
    setNotice(`有效来源 ${data.distinctValid}，新增排队 ${data.inserted}，已存在 ${data.alreadyPresent}。是否就绪以状态列表为准。`)
  }
  async function confirm(id: string, signal: AbortSignal, check: () => void, generation?: number) {
    check()
    const data = await post<{ status: string }>("ingest", { id, generation }, signal)
    check()
    setNotice(labels[data.status] ?? "已受理，等待更新")
  }
  async function ingest(file: File | undefined, signal: AbortSignal, check: () => void) {
    if (!file || !projectId || file.size > 50 * 1024 * 1024) return setNotice("请选择不超过 50 MB 的文件。")
    if (/\.(bib|ris|json)$/i.test(file.name)) {
      if (!limits || file.size > limits.maxJsonBytes) return setNotice("题录文件超出当前限额。")
      return bibliography(await file.text(), signal, check)
    }
    if (!limits?.fileHosting) return setNotice("此部署尚未启用文件托管。")
    const mimeType = file.type || (file.name.endsWith(".tex") ? "application/x-tex" : "text/plain")
    const signed = await post<{ id: string; uploadUrl: string; headers: Record<string, string> }>("upload-url", {
      filename: file.name, size: file.size, mimeType, projectId,
    }, signal)
    check()
    const response = await fetch(signed.uploadUrl, { method: "PUT", headers: signed.headers, body: file, credentials: "omit", signal })
    if (!response.ok) throw new Error()
    await confirm(signed.id, signal, check)
  }
  return <>
    <Button variant="outline" className="h-11 px-2" aria-haspopup="dialog" aria-expanded={open} onClick={() => { setOpen(true); void perform(refresh) }}>{projectId ? "项目已选" : "文献库"}</Button>
    {open && <WorkspaceDialog label={preview ? "原文定位" : "项目文献库"} onDismiss={close}
      className="m-0 ml-auto h-dvh max-h-dvh w-full max-w-lg border-l bg-background text-foreground shadow-xl backdrop:bg-black/60">
      <aside className="h-full space-y-4 overflow-y-auto overscroll-contain px-4 pb-[max(1rem,env(safe-area-inset-bottom))] text-sm [overflow-wrap:anywhere] sm:px-5">
        <div className="sticky top-0 z-10 flex flex-wrap items-center justify-between gap-1 border-b bg-background py-2">{preview && <Button variant="outline" onClick={() => setPreview("")}>返回文献库</Button>}<strong>{preview ? "原文定位" : "项目文献库"}</strong>
          <Button variant="outline" className="h-11" onClick={close}>关闭</Button></div>
        {preview ? <Passage key={preview} url={preview} /> : <>
          <div className="flex gap-2"><select aria-label="选择项目" className="min-w-0 flex-1 rounded border bg-background p-2 text-[16px]" value={projectId ?? ""} onChange={e => select(e.target.value || undefined)}>
            <option value="">选择项目</option>{projects.map(p => <option value={p.id} key={p.id}>{p.name}</option>)}
          </select><Button disabled={busy} onClick={() => perform(async (signal, check) => {
            const name = window.prompt("项目名称")?.trim()
            if (!name) return
            const p = await post<Project>("projects", { name }, signal)
            check()
            await refresh(signal, check)
            select(p.id, p.name)
          })}>新建项目</Button></div>
          {projectId && <>
            <p>当前对话将检索所选项目。支持 PDF、DOCX、TXT、Markdown、TeX、BibTeX 和 Zotero JSON。</p>
            <LibraryStatus key={projectId} projectId={projectId} refreshNo={refreshNo} onLimits={setLimits} busy={busy}
              action={(id, generation) => void perform((signal, check) => confirm(id, signal, check, generation))} />
            <input className="block w-full max-w-full" aria-label="上传文献" type="file" disabled={busy || !limits} accept=".pdf,.docx,.txt,.md,.tex,.bib,.ris,.json" onChange={e => {
              const file = e.target.files?.[0]
              e.target.value = ""
              void perform((signal, check) => ingest(file, signal, check))
            }} />
            <Button disabled={busy || !limits} variant="outline" onClick={() => perform(async (signal, check) => {
              const text = window.prompt("输入 DOI 或 arXiv ID，多个用空格分隔")
              if (text) await bibliography(text, signal, check)
            })}>导入 DOI / arXiv</Button>
            <form className="flex gap-2" onSubmit={e => {
              e.preventDefault()
              const submitted = query.trim()
              setSearch(undefined)
              void perform(async (signal, check) => {
                const { hits, retrievalMode } = await post<{ hits: LibraryHit[]; retrievalMode?: string }>(
                  "search", { projectId, query: submitted, limit: 60, includeComparison: true }, signal)
                check()
                setSearch({ projectId, query: submitted, hits })
                setNotice([!hits.length ? "本次未命中。" : "", retrievalMode === "fts-only" ? "本次仅全文检索。" : ""].join(""))
              })
            }}>
              <input className="min-w-0 flex-1 rounded border p-2 text-[16px]" required placeholder="检索已入库文献" value={query} onChange={e => setQuery(e.target.value)} />
              <Button type="submit" disabled={busy}>检索</Button>
            </form>
            {results.length > 0 && <div className="flex flex-wrap items-center justify-between gap-2">
              <span>“{search?.query}” · 共 {results.length} 篇文献</span>
              <Button variant="outline" onClick={() => perform(async (_, check) => {
                check()
                await navigator.clipboard.writeText(comparisonTable(results))
                check()
                setNotice("已复制 Markdown 对比表，含方法、数据集、指标、局限和原文位置。")
              })}>复制方法对比表</Button>
            </div>}
            {results.length > 0 && <p className="text-xs text-muted-foreground">
              方法对比仅摘录各文献召回的前 8 个片段，不代表全文结论。点击字段可核对原文；未检出不等于论文未报告。
            </p>}
            {results.map(hit => <article key={hit.chunkId} className="space-y-2 break-words border-t pt-3">
              <button className="block text-left" onClick={() => setPreview(hit.url)}>
                <strong>[{hit.source_id}] {hit.title}</strong><span className="line-clamp-3">{hit.snippet}</span>
              </button>
              <details>
                <summary className="cursor-pointer text-primary">对比字段与原文证据</summary>
                <dl className="mt-2 grid grid-cols-[auto_minmax(0,1fr)] gap-2">
                  {comparisonFields.map(key => {
                    const quote = hit.comparison?.[key]
                    return <div className="contents" key={key}>
                      <dt className="font-medium">{comparisonLabels[key]}</dt>
                      <dd>{quote ? <button type="button" className="block w-full text-left hover:underline"
                        onClick={() => setPreview(appPath("/api/documents/" + encodeURIComponent(hit.documentId) +
                          "/preview?chunkId=" + encodeURIComponent(quote.chunkId)))}>
                        {quote.text}<span className="block text-xs text-muted-foreground">{quoteLocation(quote) || "查看原文"}</span>
                      </button> : "未检出"}</dd>
                    </div>
                  })}
                </dl>
              </details>
            </article>)}
          </>}
          <p role="status">{busy ? "处理中…" : notice}</p>
        </>}
      </aside>
    </WorkspaceDialog>}
  </>
}
