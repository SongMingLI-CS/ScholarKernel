"use client"

import { useEffect, useState, useRef } from "react"
import { useLibrary } from "@/store/library"
import { apiFetch } from "@/lib/api-fetch"
import { appPath } from "@/lib/app-path"
import type { LibraryHit } from "@/lib/retrieval/hybrid-search"
import { comparisonFields, comparisonLabels, comparisonTable, quoteLocation } from "@/lib/retrieval/comparison"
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
      const { page, bbox, text } = await response.json()
      setText("第 " + page + " 页 · " + text)
      const pdf = await import("pdfjs-dist")
      pdf.GlobalWorkerOptions.workerSrc = new URL("pdfjs-dist/build/pdf.worker.min.mjs", import.meta.url).toString()
      if (abort.signal.aborted) return
      const task = pdf.getDocument(url)
      cleanup = () => { void task.destroy() }
      const sheet = await (await task.promise).getPage(page)
      const element = canvas.current
      if (!element || abort.signal.aborted) return
      const viewport = sheet.getViewport({ scale: 1.5 })
      element.width = viewport.width
      element.height = viewport.height
      await sheet.render({ canvas: element, viewport }).promise
      const ctx = element.getContext("2d")
      if (!ctx || !bbox) return
      const [x, y, right, bottom] = bbox
      ctx.fillStyle = "rgba(255,202,0,.38)"
      ctx.fillRect(x * element.width, y * element.height, (right - x) * element.width, (bottom - y) * element.height)
    }
    void load().catch(() => { if (!abort.signal.aborted) setText("无法显示原文预览") })
    return () => { abort.abort(); cleanup?.() }
  }, [url])
  return <><canvas className="w-full" ref={canvas} height={0} /><p className="whitespace-pre-wrap">{text}</p></>
}

export function ProjectLibrary() {
  const [open, setOpen] = useState(false)
  const [preview, setPreview] = useState("")
  const [projects, setProjects] = useState<Project[]>([])
  const projectId = useLibrary(s => s.projectId)
  const [query, setQuery] = useState("")
  const [results, setResults] = useState<LibraryHit[]>([])
  const [notice, setNotice] = useState("")
  const [busy, setBusy] = useState(false)
  const select = (id?: string) => { useLibrary.setState({ projectId: id }); setResults([]); setNotice("") }
  useEffect(() => {
    function click(event: MouseEvent) {
      const link = event.target instanceof Element ? event.target.closest("a") : null
      if (!link || link.origin !== location.origin || !link.pathname.startsWith(appPath("/api/documents/")) ||
          !link.pathname.endsWith("/preview") || !new URL(link.href).searchParams.has("chunkId")) return
      event.preventDefault()
      setPreview(link.href)
      setOpen(true)
    }
    document.addEventListener("click", click, true)
    return () => document.removeEventListener("click", click, true)
  }, [])
  async function perform(action: () => Promise<void>) {
    setBusy(true)
    setNotice("")
    try { await action() } catch { setNotice("请求失败，请检查文献格式、登录状态或服务配置。") }
    finally { setBusy(false) }
  }
  const post = <T,>(path: string, body: object) => apiFetch<T>("/api/documents/" + path, { method: "POST", body: JSON.stringify(body) })
  const refresh = async () => setProjects((await apiFetch<{ projects: Project[] }>("/api/documents/projects")).projects)
  async function ingest(file?: File) {
    if (!file || !projectId || file.size > 50 * 1024 * 1024) return setNotice("请选择不超过 50 MB 的文件。")
    if (/\.(bib|ris|json)$/i.test(file.name)) {
      await post("ingest", { projectId, bibliography: await file.text() })
    } else {
      const mimeType = file.type || (file.name.endsWith(".tex") ? "application/x-tex" : "text/plain")
      const signed = await post<{ id: string; uploadUrl: string; headers: Record<string, string> }>("upload-url", {
        filename: file.name, size: file.size, mimeType, projectId,
      })
      const response = await fetch(signed.uploadUrl, { method: "PUT", headers: signed.headers, body: file, credentials: "omit" })
      if (!response.ok) throw new Error()
      await post("ingest", { id: signed.id })
    }
    setNotice("文献已进入解析队列。")
  }
  return <>
    <Button variant="outline" className="h-11" onClick={() => { setOpen(true); void perform(refresh) }}>{projectId ? "项目已选" : "文献库"}</Button>
    {open && <aside className="fixed inset-y-0 right-0 z-[90] w-full max-w-lg space-y-4 overflow-auto border-l bg-background p-5 text-sm shadow-xl">
      <div className="flex items-center justify-between">{preview && <Button variant="outline" onClick={() => setPreview("")}>返回文献库</Button>}<strong>{preview ? "原文定位" : "项目文献库"}</strong>
        <Button variant="outline" onClick={() => { setOpen(false); setPreview("") }}>关闭</Button></div>
      {preview ? <Passage key={preview} url={preview} /> : <>
        <div className="flex gap-2"><select className="min-w-0 flex-1 rounded border bg-background p-2" value={projectId ?? ""} onChange={e => select(e.target.value || undefined)}>
          <option value="">选择项目</option>{projects.map(p => <option value={p.id} key={p.id}>{p.name}</option>)}
        </select><Button disabled={busy} onClick={() => perform(async () => {
          const name = window.prompt("项目名称")?.trim()
          if (!name) return
          const p = await post<Project>("projects", { name })
          await refresh()
          select(p.id)
        })}>新建项目</Button></div>
        {projectId && <>
          <p>当前对话将检索所选项目。支持 PDF、DOCX、TXT、Markdown、TeX、BibTeX 和 Zotero JSON。</p>
          <input type="file" disabled={busy} accept=".pdf,.docx,.txt,.md,.tex,.bib,.ris,.json" onChange={e => {
            const file = e.target.files?.[0]
            e.target.value = ""
            void perform(() => ingest(file))
          }} />
          <Button disabled={busy} variant="outline" onClick={() => perform(async () => {
            const bibliography = window.prompt("输入 DOI 或 arXiv ID，多个用空格分隔")
            if (bibliography) {
              await post("ingest", { projectId, bibliography })
              setNotice("文献已进入解析队列。")
            }
          })}>导入 DOI / arXiv</Button>
          <form className="flex gap-2" onSubmit={e => {
            e.preventDefault()
            void perform(async () => {
              const { hits } = await post<{ hits: LibraryHit[] }>("search", { projectId, query, limit: 60, includeComparison: true })
              setResults(hits)
              if (!hits.length) setNotice("暂无已索引的文献。")
            })
          }}>
            <input className="min-w-0 flex-1 rounded border p-2" required placeholder="检索已入库文献" value={query} onChange={e => setQuery(e.target.value)} />
            <Button type="submit" disabled={busy}>检索</Button>
          </form>
          {results.length > 0 && <div className="flex items-center justify-between gap-2">
            <span>共 {results.length} 篇文献</span>
            <Button variant="outline" onClick={() => perform(async () => {
              await navigator.clipboard.writeText(comparisonTable(results))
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
    </aside>}
  </>
}
