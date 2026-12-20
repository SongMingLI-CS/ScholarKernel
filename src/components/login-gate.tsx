"use client"

import { useAgentStore } from "@/store/useAgentStore"
import { appPath } from "@/lib/app-path"
import { requestAccountErasure } from "@/lib/auth/erase-client"
import { notifySessionExpired } from "@/lib/api-fetch"

import { createContext, memo, useCallback, useContext, useEffect, useState } from "react"
import { signIn } from "next-auth/react"
import { Lock, LogOut } from "lucide-react"

import { Button } from "@/components/ui/button"

const SignedIn = createContext<"open" | "single" | "multi">("open")
const providers = { github: "GitHub", google: "Google", oidc: "企业 SSO" }
type Provider = keyof typeof providers
type SessionInfo = { authEnabled: boolean; authenticated: boolean; multiUser: boolean; providers: Provider[] }

export function LogoutButton() {
  const enabled = useContext(SignedIn)
  const [error, setError] = useState(false)
  const [erasing, setErasing] = useState(false)
  if (enabled === "open") return null
  async function logout() {
    if (useAgentStore.getState().actions.hasDrafts() && !window.confirm("还有未保存的草稿，请先下载。仍要退出吗？")) return
    try {
      const response = await fetch(appPath("/api/auth/logout"), { method: "POST" })
      if (!response.ok) throw new Error()
      useAgentStore.getState().actions.clearSession()
      window.dispatchEvent(new Event("sk:session-clear"))
      window.location.replace(appPath("/login"))
    } catch {
      setError(true)
    }
  }
  return (
    <div className="space-y-1">
    {enabled === "multi" && <div className="flex justify-between px-2 text-xs text-muted-foreground">
      <a href={appPath("/api/account/export")} download>导出账户数据</a>
      <button disabled={erasing} onClick={async () => {
        if (erasing || window.prompt("将永久删除账户、文稿和未保存的草稿。有待核对付款时将暂停充值。输入 DELETE 确认") !== "DELETE") return
        setErasing(true)
        const result = await requestAccountErasure()
        if (result.message) window.alert(result.message)
        if (result.status === "erased") {
          useAgentStore.getState().actions.clearSession()
          window.dispatchEvent(new Event("sk:session-clear"))
          window.location.replace(appPath("/login"))
          return
        }
        if (result.status === "expired") notifySessionExpired()
        setErasing(false)
      }}>{erasing ? "正在删除…" : "删除账户"}</button>
    </div>}
    <Button variant="ghost" className="w-full" disabled={erasing} onClick={logout}>
      <LogOut className="size-4" />{error ? "退出失败，重试" : "退出登录"}
    </Button>
    </div>
  )
}

type SessionState =
  | { status: "loading" }
  | { status: "open"; mode: "open" | "single" | "multi" }
  | ({ status: "locked" } & SessionInfo)
  | { status: "error"; message: string }

export const LoginGate = memo(function LoginGate({ children }: { children: React.ReactNode }) {
  const [session, setSession] = useState<SessionState>({ status: "loading" })
  const [email, setEmail] = useState("")
  const [registering, setRegistering] = useState(false)
  const [notice, setNotice] = useState("")
  const [password, setPassword] = useState("")
  const [busy, setBusy] = useState(false)
  const [error, setError] = useState<string | null>(null)

  const refreshSession = useCallback(async () => {
    try {
      const res = await fetch(appPath("/api/auth/session"), { credentials: "include", cache: "no-store" })
      if (!res.ok) throw new Error(`HTTP ${res.status}`)
      const data = (await res.json()) as SessionInfo
      if (!data.authEnabled || data.authenticated) {
        setSession({ status: "open", mode: !data.authEnabled ? "open" : data.multiUser ? "multi" : "single" })
        return
      }
      setSession({ ...data, status: "locked" })
    } catch (e) {
      setSession({ status: "error", message: e instanceof Error ? e.message : "SessionCheckFailed" })
    }
  }, [])

  useEffect(() => {
    const controller = new AbortController()
    void Promise.resolve().then(() => { if (!controller.signal.aborted) return refreshSession() })
    return () => controller.abort()
  }, [refreshSession])

  useEffect(() => {
    const onExpired = () => {
      useAgentStore.getState().actions.clearSession()
      setSession({ status: "loading" })
      void refreshSession()
    }
    window.addEventListener("sk:session-expired", onExpired)
    return () => window.removeEventListener("sk:session-expired", onExpired)
  }, [refreshSession])

  const onLogin = async () => {
    if (session.status !== "locked" || busy) return
    setNotice("")
    setBusy(true)
    setError(null)
    try {
      const res = await fetch(appPath(registering ? "/api/auth/register" : "/api/auth/login"), {
        method: "POST",
        credentials: "include",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify(session.multiUser ? { email, password } : { password }),
      })
      if (!res.ok) {
        if (res.status === 429) throw new Error(`操作过于频繁，请在 ${res.headers.get("Retry-After") || 60} 秒后重试。`)
        if (res.status === 401) throw new Error(session.multiUser ? "邮箱或密码错误" : "访问密码错误")
        throw new Error(registering ? "注册失败，请检查邮箱和密码格式。" : "暂时无法登录，请稍后重试。")
      }
      setPassword("")
      if (registering) {
        setRegistering(false)
        setNotice("注册请求已处理，请使用邮箱和密码登录。")
        return
      }
      await refreshSession()
    } catch (e) {
      setError(e instanceof Error ? e.message : "LoginFailed")
    } finally {
      setBusy(false)
    }
  }

  if (session.status === "loading") {
    return (
      <div className="flex h-dvh w-full items-center justify-center bg-background font-mono text-sm text-muted-foreground">
        验证会话…
      </div>
    )
  }

  if (session.status === "error") {
    return (
      <div className="flex h-dvh w-full items-center justify-center bg-background px-4">
        <div className="max-w-md rounded-sm border border-dashed border-border/70 p-6 text-center">
          <div className="font-mono text-sm text-rose-300">无法验证登录状态：{session.message}</div>
          <Button className="mt-4" variant="outline" onClick={() => void refreshSession()}>
            重试
          </Button>
        </div>
      </div>
    )
  }

  if (session.status === "locked") {
    const inputClass = "mt-1.5 w-full rounded-md border border-border bg-background px-3 py-2.5 text-[16px] outline-none focus:border-sidebar-primary"
    return (
      <main className="flex h-dvh items-center justify-center overflow-y-auto bg-background px-5 text-foreground">
        <div className="my-auto w-full max-w-sm space-y-5 rounded-xl border border-border bg-card p-7 shadow-lg">
          <div className="flex items-center gap-2 text-sm font-semibold">
            <Lock className="size-4 text-sidebar-primary" />ScholarKernel
          </div>
          <h1 className="text-2xl font-semibold">{registering ? "创建账号" : "登录"}</h1>
          <form className="space-y-4" onSubmit={event => { event.preventDefault(); void onLogin() }}>
            {session.multiUser && (
              <label className="block text-sm">邮箱
                <input type="email" autoComplete="email" required maxLength={254} className={inputClass}
                  value={email} onChange={event => setEmail(event.target.value)} />
              </label>
            )}
            <label className="block text-sm">{session.multiUser ? "密码" : "访问密码"}
              <input type="password" required autoComplete={registering ? "new-password" : "current-password"}
                value={password} onChange={event => setPassword(event.target.value)} className={inputClass}
                placeholder={session.multiUser ? undefined : "访问密码"} />
            </label>
            {registering && <p className="text-xs leading-5 text-muted-foreground">至少 12 个字符，包含字母和数字，最多 72 个 UTF-8 字节。</p>}
            {error && <p role="alert" className="text-sm text-destructive">{error}</p>}
            {notice && <p role="status" className="text-sm text-muted-foreground">{notice}</p>}
            <Button className="h-11 w-full" type="submit" disabled={busy || !password.trim()}>
              {busy ? "提交中…" : registering ? "创建账号" : "登录"}
            </Button>
          </form>
          {!registering && session.providers?.map(provider => (
            <Button key={provider} variant="outline" className="w-full" disabled={busy}
              onClick={async () => {
                setBusy(true)
                try {
                  await signIn(provider, { redirectTo: window.location.href })
                } catch {
                  setError("无法连接登录服务，请稍后重试。")
                  setBusy(false)
                }
              }}>使用 {providers[provider]} 登录</Button>
          ))}
          {session.multiUser && <button type="button" disabled={busy}
            className="w-full text-sm text-muted-foreground underline-offset-4 hover:underline"
            onClick={() => {
              setError(null)
              setNotice("")
              setPassword("")
              setRegistering(!registering)
            }}>{registering ? "已有账号，返回登录" : "注册新账号"}</button>}
        </div>
      </main>
    )
  }

  return <SignedIn.Provider value={session.mode}>{children}</SignedIn.Provider>
})
