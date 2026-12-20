"use client"

import { memo, useEffect, useRef } from "react"
import { AnimatePresence, motion } from "framer-motion"
import { useSearchParams } from "next/navigation"
import dynamic from "next/dynamic"
import { Menu, X } from "lucide-react"

import { AuthProvider } from "@/components/auth-provider"
import { LearningStudioLaunch } from "@/components/learning-studio-launch"
import { LoginGate } from "@/components/login-gate"
import { OnboardingWizard } from "@/components/onboarding-wizard"
import { ChatPanel } from "@/components/chat-panel"
import { CorsHelpDialog } from "@/components/cors-help-dialog"
import { DashboardPanel } from "@/components/dashboard-panel"
import { KeysPanel } from "@/components/keys-panel"
import { ModelsPanel } from "@/components/models-panel"
import { SettingsPanel } from "@/components/settings-panel"
import { Sidebar } from "@/components/sidebar"
import { ToastHost } from "@/components/toast-host"
import { Button } from "@/components/ui/button"
import { useMediaQuery } from "@/hooks/use-media-query"
import { cn } from "@/lib/utils"
import { useAgentStore, type PanelId } from "@/store/useAgentStore"

const CollaborativeCanvas = dynamic(() => import("./collaborative-canvas").then(m => m.CollaborativeCanvas), { ssr: false })

function PanelBody({ panel }: { panel: PanelId }) {
  switch (panel) {
    case "dashboard":
      return <DashboardPanel />
    case "chat":
      return <ChatPanel />
    case "keys":
      return <KeysPanel />
    case "models":
      return <ModelsPanel />
    case "settings":
      return <SettingsPanel />
    default:
      return <DashboardPanel />
  }
}

export const AppShell = memo(function AppShell() {
  const sharedId = useSearchParams().get("canvas")
  const active = useAgentStore((s) => s.ui.activePanel)
  const mobileNavOpen = useAgentStore((s) => s.ui.sidebarDrawerOpen)
  const setMobileNavOpen = useAgentStore((s) => s.actions.setSidebarDrawerOpen)
  const isDesktop = useMediaQuery("(min-width: 64rem)")
  const closeNav = useRef<HTMLButtonElement>(null)
  const drawer = mobileNavOpen && !isDesktop
  useEffect(() => {
    if (!mobileNavOpen) return
    if (isDesktop) { setMobileNavOpen(false); return }
    const opener = document.activeElement
    closeNav.current?.focus()
    function escape(event: KeyboardEvent) {
      if (event.key === "Escape" && !event.defaultPrevented && !document.querySelector("dialog[open]")) {
        event.preventDefault()
        setMobileNavOpen(false)
      }
    }
    window.addEventListener("keydown", escape, true)
    return () => {
      window.removeEventListener("keydown", escape, true)
      if (opener instanceof HTMLElement && opener.isConnected) opener.focus()
    }
  }, [isDesktop, mobileNavOpen, setMobileNavOpen])
  const heartbeat = useAgentStore((s) => s.actions.heartbeatSessionKeys)
  const pushToast = useAgentStore((s) => s.actions.pushToast)

  useEffect(() => {
    heartbeat()
    const id = window.setInterval(() => heartbeat(), 30 * 60 * 1000)
    return () => window.clearInterval(id)
  }, [heartbeat])

  useEffect(() => {
    const onLeave = (event: BeforeUnloadEvent) => {
      if (!useAgentStore.getState().actions.hasDrafts()) return
      event.preventDefault()
      event.returnValue = true
    }
    const flush = () => useAgentStore.getState().actions.flushPendingCanvases()
    const onVisibility = () => { if (document.visibilityState === "hidden") flush() }
    document.addEventListener("visibilitychange", onVisibility)
    window.addEventListener("pagehide", flush)
    window.addEventListener("beforeunload", onLeave)
    const onExpired = () => {
      pushToast({ messageKey: "session.heartbeat.expired", variant: "error", ttlMs: 6200 })
    }
    window.addEventListener("sk:session-expired", onExpired)
    return () => {
      document.removeEventListener("visibilitychange", onVisibility)
      window.removeEventListener("pagehide", flush)
      window.removeEventListener("beforeunload", onLeave)
      window.removeEventListener("sk:session-expired", onExpired)
    }
  }, [pushToast])

  return (
    <AuthProvider>
    <LoginGate>
      {sharedId && process.env.NEXT_PUBLIC_COLLAB_URL ? <CollaborativeCanvas key={sharedId} id={sharedId} /> : <>
      <LearningStudioLaunch />
      <OnboardingWizard>
      <div className="relative h-dvh w-full overflow-hidden bg-background text-foreground">
      <div className="sk-grid-overlay pointer-events-none fixed inset-0 z-0" aria-hidden />
      <div className="sk-vignette pointer-events-none fixed inset-0 z-0" aria-hidden />
      <div className="relative z-[1] flex h-dvh w-full overflow-hidden bg-background">
        {mobileNavOpen ? (
          <button
            type="button"
            className="fixed inset-0 z-40 bg-black/50 lg:hidden"
            tabIndex={-1} aria-hidden="true"
            onClick={() => setMobileNavOpen(false)}
          />
        ) : null}
        <aside
          className={cn(
            "flex h-full w-[min(360px,100vw)] shrink-0 flex-col overflow-hidden border-border/60 bg-sidebar text-sidebar-foreground",
            "fixed inset-y-0 left-0 z-50 transition-transform duration-200 ease-out lg:relative lg:translate-x-0 lg:border-r",
            mobileNavOpen ? "translate-x-0" : "invisible -translate-x-full lg:visible lg:translate-x-0"
          )}
        >
          <div className="flex shrink-0 items-center justify-between border-b px-4 lg:hidden">
            <span className="text-sm font-medium">ScholarKernel</span>
            <Button ref={closeNav} variant="ghost" className="size-11" aria-label="Close navigation"
              onClick={() => setMobileNavOpen(false)}><X /></Button>
          </div>
          <div className="min-h-0 flex-1 overflow-y-auto sk-scrollbar-hide">
            <Sidebar onNavigate={() => setMobileNavOpen(false)} />
          </div>
        </aside>
        <main inert={drawer} className="relative flex h-full min-h-0 min-w-0 flex-1 flex-col overflow-hidden bg-background">
          {active !== "chat" ? (
            <div className="flex shrink-0 items-center gap-2 border-b border-border/60 px-3 py-2 lg:hidden">
              <Button
                type="button"
                variant="ghost"
                size="icon-sm"
                className="size-11"
                aria-label="Open navigation"
                onClick={() => setMobileNavOpen(true)}
              >
                <Menu className="h-5 w-5" />
              </Button>
              <span className="font-mono text-xs text-muted-foreground">ScholarKernel</span>
            </div>
          ) : null}
          <AnimatePresence mode="wait">
            <motion.div
              key={active}
              initial={false}
              animate={{ opacity: 1, x: 0 }}
              exit={{ opacity: 0, x: -10 }}
              transition={{ duration: 0.22, ease: [0.22, 1, 0.36, 1] }}
              className={cn("flex min-h-0 flex-1 flex-col", active === "chat" ? "overflow-hidden" : "overflow-y-auto sk-scrollbar")}
            >
              <PanelBody panel={active} />
            </motion.div>
          </AnimatePresence>
        </main>
      </div>

      <CorsHelpDialog />
      <ToastHost />
    </div>
      </OnboardingWizard>
      </>}
    </LoginGate>
    </AuthProvider>
  )
})
