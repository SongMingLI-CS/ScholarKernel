"use client"

import { browserOperationId } from "@/lib/browser-uuid"

import { useEffect, useState, useRef } from "react"
import { HocuspocusProvider } from "@hocuspocus/provider"
import Collaboration from "@tiptap/extension-collaboration"
import { EditorContent, useEditor } from "@tiptap/react"
import { diffWords } from "diff"
import * as Y from "yjs"
import { appPath } from "@/lib/app-path"
import { apiFetch, ApiResponseError } from "@/lib/api-fetch"
import { sharedExtensions } from "@/lib/collaboration/extensions"
import { htmlToMarkdown } from "@/lib/markdown-bridge"
import { Button } from "./ui/button"

type Version = { version: number; createdAt: string }

export function CollaborativeCanvas({ id }: { id: string }) {
  const [doc] = useState(() => new Y.Doc())
  const [history, setHistory] = useState<Version[]>([])
  const [status, setStatus] = useState("连接中…")
  const [revision, setRevision] = useState<Version & { content: string }>()
  const [confirmed, setConfirmed] = useState<number>()
  const [next, setNext] = useState<number | null>(null)
  const [copyId, setCopyId] = useState("")
  const seq = useRef(0)
  const draft = useRef("")
  const [email, setEmail] = useState("")
  const [notice, setNotice] = useState("")
  const url = "/api/collaboration/" + encodeURIComponent(id)
  const editor = useEditor({
    immediatelyRender: false,
    extensions: [...sharedExtensions(), Collaboration.configure({ document: doc })],
    editorProps: { attributes: { class: "prose dark:prose-invert min-h-96 max-w-none outline-none" } },
  }, [doc])

  useEffect(() => {
    const invalidate = () => { seq.current++ }
    let disposed = false
    let denied = false
    const leave = (revoked = false) => {
      if (disposed) return
      denied ||= revoked
      invalidate()
      setStatus(denied ? "需要文档编辑权限" : "连接已断开")
      setRevision(undefined)
      setConfirmed(undefined)
      setHistory([])
      setCopyId("")
      setNotice("")
      setNext(null)
    }
    const provider = new HocuspocusProvider({
      url: process.env.NEXT_PUBLIC_COLLAB_URL!,
      name: "document:" + id,
      document: doc,
      token: async () => {
        if (disposed || denied) return ""
        try {
          const result = await apiFetch<{ token: string; version: number }>(url + "?view=ticket")
          if (disposed || denied) return ""
          setConfirmed(result.version)
          return result.token
        } catch (error) {
          leave(error instanceof ApiResponseError && [403, 404].includes(error.status))
          return ""
        }
      },
      onSynced: ({ state }) => {
        if (!state) leave()
        else if (!disposed && !denied) setStatus("连接同步完成")
      },
      // Hocuspocus can close one document while the multiplexed WebSocket remains connected.
      onClose: ({ event }) => leave(event.reason === "Forbidden"),
      onDisconnect: () => leave(),
      onAuthenticationFailed: () => leave(true),
    })
    return () => { disposed = true; invalidate(); provider.destroy() }
  }, [id, doc, url])

  async function readHistory(before?: number) {
    const request = ++seq.current
    try {
      const result = await apiFetch<{ history: Version[]; version: number; next: number | null }>(
        url + "?view=history" + (before ? "&before=" + before : ""))
      if (seq.current !== request) return
      setConfirmed(result.version)
      setHistory(old => before ? [...old, ...result.history] : result.history)
      setNext(result.next)
      setNotice(result.history.length ? "" : "尚无历史版本")
    } catch { if (seq.current === request) setNotice("读取历史版本失败") }
  }

  async function inspect(version: number) {
    const request = ++seq.current
    try {
      const result = await apiFetch<{ revision: Version & { content: string }; version: number }>(url + "?view=revision&version=" + version)
      if (seq.current !== request) return
      draft.current = browserOperationId()
      setConfirmed(result.version)
      setRevision(result.revision)
      setCopyId("")
    } catch { if (seq.current === request) setNotice("版本不可用") }
  }

  async function share(revoke: boolean) {
    try {
      await apiFetch(url, { method: "POST", body: JSON.stringify({ email, revoke }) })
      setNotice(revoke ? "已处理撤销请求" : "已处理授权请求，请将本页链接分享给协作者。")
    } catch { setNotice("仅文档所有者可以更改编辑权限。") }
  }

  return <main className="h-dvh overflow-auto bg-background text-foreground">
    <header className="flex flex-wrap items-center gap-3 border-b p-4">
      <a href={appPath("/")}>← ScholarKernel</a>
      <strong>协同画布</strong><span role="status" className="mr-auto text-sm">{status} · 最近查到的服务器版本 {confirmed ?? "未知"}，当前输入可能尚未提交</span>
      <Button variant="outline" disabled={status !== "连接同步完成"} onClick={() => {
        if (!editor || editor.state.selection.empty) return setNotice("请先选中要批注的文字。")
        const note = window.prompt("批注")
        if (note?.trim()) editor.chain().focus().setMark("comment", { note: note.slice(0, 1000) }).run()
      }}>批注</Button>
      <Button variant="outline" disabled={status !== "连接同步完成"} onClick={() => void readHistory()}>刷新版本</Button>
      {status !== "连接同步完成" && status !== "连接中…" &&
        <Button variant="outline" onClick={() => window.location.reload()}>重新核对权限并连接</Button>}
        </header>
    <div className="mx-auto grid max-w-6xl gap-8 p-6 md:grid-cols-[1fr_18rem]">
      <article className="min-w-0">{status === "连接同步完成" && <EditorContent editor={editor} />}</article>
      <aside className="space-y-3 text-sm">
        <input type="email" value={email} onChange={e => setEmail(e.target.value)} placeholder="协作者邮箱" className="w-full rounded border p-2" />
        <div className="flex gap-2">
          <Button disabled={!email} onClick={() => share(false)}>授权编辑</Button>
          <Button variant="outline" disabled={!email} onClick={() => share(true)}>撤销</Button>
        </div>
        <p>{notice}</p>
        {history.map(item => <button className="block underline" key={item.version} onClick={() => void inspect(item.version)}>
          版本 {item.version} · {new Date(item.createdAt).toLocaleString()}
        </button>)}
        {next && <Button onClick={() => void readHistory(next)}>更早版本</Button>}
        {revision && editor && <div className="space-y-2">
          <div className="max-h-96 overflow-y-auto whitespace-pre-wrap">
            {diffWords(htmlToMarkdown(editor.getHTML()), revision.content).map((part, i) =>
              <span key={i} className={part.added ? "text-green-600" : part.removed ? "text-red-500 line-through" : ""}>{part.value}</span>)}
          </div>
          <p>仅所有者可另存，保留原稿和原授权。无快照时副本仅含正文，可能缺失批注。</p>
          <Button disabled={status !== "连接同步完成" || !!copyId} onClick={async () => {
            const request = ++seq.current
            try {
              const result = await apiFetch<{ id: string; withSnapshot: boolean }>(url + "/copy", {
                method: "POST", body: JSON.stringify({ version: revision.version, draftId: draft.current }),
              })
              if (request === seq.current) {
                setCopyId(result.id)
                setNotice(result.withSnapshot ? "已另存含协作快照的副本" : "已另存正文副本")
              }
            } catch { if (request === seq.current) setNotice("未确认另存，请核对文稿和权限后重试。") }
          }}>另存版本 {revision.version}</Button>
          {copyId && <p>请在原会话的文稿列表中打开副本 · {copyId.slice(-6)}</p>}
        </div>}
      </aside>
    </div>
  </main>
}
