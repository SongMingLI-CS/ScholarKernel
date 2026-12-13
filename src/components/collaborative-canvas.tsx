"use client"

import { useEffect, useState } from "react"
import { HocuspocusProvider } from "@hocuspocus/provider"
import Collaboration from "@tiptap/extension-collaboration"
import { EditorContent, useEditor } from "@tiptap/react"
import { diffWords } from "diff"
import * as Y from "yjs"
import { appPath } from "@/lib/app-path"
import { apiFetch } from "@/lib/api-fetch"
import { sharedExtensions } from "@/lib/collaboration/extensions"
import { markdownToCanvasHtml, htmlToMarkdown } from "@/lib/markdown-bridge"
import { Button } from "./ui/button"

type Version = { version: number; actorId: string; content: string; createdAt: string }

export function CollaborativeCanvas({ id }: { id: string }) {
  const [doc] = useState(() => new Y.Doc())
  const [history, setHistory] = useState<Version[]>([])
  const [status, setStatus] = useState("连接中…")
  const [revision, setRevision] = useState<Version>()
  const [email, setEmail] = useState("")
  const [notice, setNotice] = useState("")
  const url = "/api/collaboration/" + encodeURIComponent(id)
  const editor = useEditor({
    immediatelyRender: false,
    extensions: [...sharedExtensions(), Collaboration.configure({ document: doc })],
    editorProps: { attributes: { class: "prose dark:prose-invert min-h-96 max-w-none outline-none" } },
  }, [doc])

  useEffect(() => {
    const provider = new HocuspocusProvider({
      url: process.env.NEXT_PUBLIC_COLLAB_URL!,
      name: "document:" + id,
      document: doc,
      token: async () => {
        try {
          const result = await apiFetch<{ token: string; history: Version[] }>(url)
          setHistory(result.history)
          return result.token
        } catch {
          setStatus("需要文档编辑权限")
          return ""
        }
      },
      onSynced: () => setStatus("已同步"),
      onDisconnect: () => setStatus("连接已断开"),
      onAuthenticationFailed: () => setStatus("需要文档编辑权限"),
    })
    return () => provider.destroy()
  }, [id, doc, url])

  async function share(revoke: boolean) {
    try {
      await apiFetch(url, { method: "POST", body: JSON.stringify({ email, revoke }) })
      setNotice(revoke ? "已处理撤销请求" : "已处理授权请求，请将本页链接分享给协作者。")
    } catch { setNotice("仅文档所有者可以更改编辑权限。") }
  }

  return <main className="h-dvh overflow-auto bg-background text-foreground">
    <header className="flex flex-wrap items-center gap-3 border-b p-4">
      <a href={appPath("/")}>← ScholarKernel</a>
      <strong>协同画布</strong><span role="status" className="mr-auto text-sm">{status}</span>
      <Button variant="outline" onClick={() => {
        if (!editor || editor.state.selection.empty) return setNotice("请先选中要批注的文字。")
        const note = window.prompt("批注")
        if (note?.trim()) editor.chain().focus().setMark("comment", { note: note.slice(0, 1000) }).run()
      }}>批注</Button>
      <Button variant="outline" onClick={async () => {
        try {
          const result = await apiFetch<{ history: Version[] }>(url)
          setHistory(result.history)
          setNotice(result.history.length ? "" : "尚无历史版本")
        } catch { setNotice("读取历史版本失败") }
      }}>刷新版本</Button>
    </header>
    <div className="mx-auto grid max-w-6xl gap-8 p-6 md:grid-cols-[1fr_18rem]">
      <article className="min-w-0">{status === "已同步" && <EditorContent editor={editor} />}</article>
      <aside className="space-y-3 text-sm">
        <input type="email" value={email} onChange={e => setEmail(e.target.value)} placeholder="协作者邮箱" className="w-full rounded border p-2" />
        <div className="flex gap-2">
          <Button disabled={!email} onClick={() => share(false)}>授权编辑</Button>
          <Button variant="outline" disabled={!email} onClick={() => share(true)}>撤销</Button>
        </div>
        <p>{notice}</p>
        {history.map(item => <button className="block underline" key={item.version} onClick={() => setRevision(item)}>
          版本 {item.version} · {new Date(item.createdAt).toLocaleString()}
        </button>)}
        {revision && editor && <div className="space-y-2">
          <div className="max-h-96 overflow-y-auto whitespace-pre-wrap">
            {diffWords(htmlToMarkdown(editor.getHTML()), revision.content).map((part, i) =>
              <span key={i} className={part.added ? "text-green-600" : part.removed ? "text-red-500 line-through" : ""}>{part.value}</span>)}
          </div>
          <Button onClick={() => {
            if (window.confirm("用所选历史版本替换当前内容？")) editor.commands.setContent(markdownToCanvasHtml(revision.content))
          }}>恢复版本 {revision.version}</Button>
        </div>}
      </aside>
    </div>
  </main>
}
