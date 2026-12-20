"use client"

import { appPath } from "@/lib/app-path"

import { memo, useEffect, useMemo, useState } from "react"
import type { ComponentType, ReactNode } from "react"
import { Cloud, Gauge, Zap } from "lucide-react"

import type { BillingMetricsPayload, MeasurementState } from "@/lib/billing/billing-metrics"
import { useT } from "@/lib/locales"
import { cn } from "@/lib/utils"
import { selectLastChatInference, useAgentStore } from "@/store/useAgentStore"

function inferCharsPerSec(chars: number, totalMs: number, ttftMs: number | null): number | null {
  if (totalMs <= 0 || chars <= 0) return null
  const genMs = ttftMs != null ? Math.max(totalMs - ttftMs, 1) : totalMs
  return Math.round((chars / genMs) * 1000)
}

function formatUsd(value: number): string {
  if (value < 0.0001) return "$0.0000"
  if (value < 0.01) return `$${value.toFixed(4)}`
  return `$${value.toFixed(3)}`
}

const stateLabels: Record<"zh" | "en", Record<MeasurementState, string>> = {
  zh: { estimated: "估算", review: "待核对", legacy: "旧记录", confirmed: "已计量" },
  en: { estimated: "Estimated", review: "Review", legacy: "Legacy", confirmed: "Measured" },
}

function micro(value: string | null) {
  if (value == null || !/^-?\d+$/.test(value)) return "—"
  const amount = BigInt(value)
  const digits = (amount < 0n ? -amount : amount).toString().padStart(7, "0")
  return (amount < 0n ? "-$" : "$") + digits.slice(0, -6) + "." + digits.slice(-6)
}

function MetricRow({
  icon: Icon,
  label,
  value,
}: {
  icon: ComponentType<{ className?: string }>
  label: string
  value: ReactNode
}) {
  return (
    <div className="relative flex items-center justify-between gap-2">
      <div className="flex min-w-0 items-center gap-2">
        <span
          className={cn(
            "inline-flex h-6 w-6 shrink-0 items-center justify-center rounded-sm border border-border/50 bg-background/50",
            "shadow-[0_0_12px_oklch(0.72_0.16_200/0.12)]"
          )}
        >
          <Icon className="h-3.5 w-3.5 text-muted-foreground" />
        </span>
        <span className="truncate font-mono text-[10px] font-medium uppercase tracking-wider text-muted-foreground">{label}</span>
      </div>
      <div className="min-w-0 font-mono text-[10px] leading-tight">{value}</div>
    </div>
  )
}

export const CloudMetrics = memo(function CloudMetrics() {
  const t = useT()
  const lang = useAgentStore(s => s.settings.lang)
  const stateLabel = stateLabels[lang]
  const en = lang === "en"
  const streaming = useAgentStore((s) => s.inference.streaming)
  const lastChatInference = useAgentStore(selectLastChatInference)
  const [billing, setBilling] = useState<BillingMetricsPayload | null>()

  useEffect(() => {
    const lifetime = new AbortController()
    let busy = false
    const load = async () => {
      if (busy || lifetime.signal.aborted) return
      busy = true
      try {
        const res = await fetch(appPath("/api/user/billing-metrics"), {
          cache: "no-store", signal: AbortSignal.any([lifetime.signal, AbortSignal.timeout(10_000)]),
        })
        if (!res.ok) throw new Error("BillingUnavailable")
        const data = (await res.json()) as BillingMetricsPayload
        if (!lifetime.signal.aborted) setBilling(data)
      } catch {
        if (!lifetime.signal.aborted) setBilling(null)
      } finally {
        busy = false
      }
    }
    void load()
    const timer = setInterval(load, 12_000)
    window.addEventListener("online", load)
    return () => {
      lifetime.abort()
      window.removeEventListener("online", load)
      clearInterval(timer)
    }
  }, [streaming?.active])

  const metrics = useMemo(() => {
    if (streaming?.active) {
      return {
        ttftMs: streaming.ttftMs,
        speed: inferCharsPerSec(streaming.chars, streaming.totalMs, streaming.ttftMs),
      }
    }
    if (lastChatInference) {
      return {
        ttftMs: lastChatInference.ttftMs,
        speed: inferCharsPerSec(lastChatInference.chars, lastChatInference.totalMs, lastChatInference.ttftMs),
      }
    }
    return { ttftMs: null as number | null, speed: null as number | null }
  }, [lastChatInference, streaming])

  const status = billing ? (en ? "Billing connected" : "账单已连接")
    : billing === null ? (en ? "Billing unavailable" : "账单暂不可用") : (en ? "Loading" : "读取中")
  const ttftLabel = metrics.ttftMs == null ? "—" : `${metrics.ttftMs}ms`
  const speedLabel = metrics.speed == null ? "—" : `${metrics.speed} ${en ? "chars/s" : "字符/s"}`
  const usagePercent = billing?.usagePercent ?? 0
  const quotaBarColor =
    usagePercent >= 95 ? "bg-rose-500" : usagePercent >= 80 ? "bg-amber-400" : "bg-emerald-400"

  return (
    <div className="grid gap-2">
      <div className="relative overflow-hidden rounded-sm border border-emerald-500/25 bg-background/25 px-3 py-2.5 shadow-[inset_0_0_0_1px_oklch(0.72_0.19_145/0.08),0_0_32px_oklch(0.72_0.19_145/0.06)]">
        <div className="pointer-events-none absolute inset-0 opacity-35 mix-blend-screen" aria-hidden>
          <div className="sk-monitor-scan" />
        </div>

        <MetricRow
          icon={Cloud}
          label={t("sidebar.cloudMetrics.status")}
          value={
            <span role="status" className={cn("font-semibold", billing ? "text-emerald-400" : "text-amber-500")}>
              {status}
            </span>
          }
        />

        <div className="my-2 h-px bg-gradient-to-r from-transparent via-emerald-500/20 to-transparent" aria-hidden />

        {billing ? (
          <div className="mb-2 space-y-1.5">
            <div className="flex items-center justify-between font-mono text-[10px] tabular-nums">
              <span className="text-muted-foreground">{t("sidebar.cloudMetrics.quota")}</span>
              <span className={cn(usagePercent >= 95 ? "text-rose-300/90" : "text-cyan-200/90")}>
                {billing.tokenUsed.toLocaleString()} / {billing.tokenQuota.toLocaleString()}
              </span>
            </div>
            <div className="w-full rounded-full bg-gray-800 h-1.5 overflow-hidden">
              <div
                className={cn("h-1.5 rounded-full transition-all duration-500", quotaBarColor)}
                style={{ width: `${Math.min(100, usagePercent)}%` }}
              />
            </div>
            <div className="flex justify-between font-mono text-[9px] text-muted-foreground tabular-nums">
              <span>{t("sidebar.cloudMetrics.spent")}: {formatUsd(billing.totalSpent)}</span>
              <span>{usagePercent}%</span>
            </div>
          </div>
        ) : null}

        <MetricRow
          icon={Gauge}
          label={t("sidebar.cloudMetrics.performance")}
          value={
            <span className="inline-flex flex-wrap items-center justify-end gap-x-2 gap-y-0.5 tabular-nums">
              <span className="text-muted-foreground">{t("chat.ttft")}</span>
              <span className="text-cyan-200/90">{ttftLabel}</span>
              <span className="text-border/40">·</span>
              <span className="inline-flex items-center gap-1">
                <Zap className="h-3 w-3 text-amber-300/80" aria-hidden />
                <span className="text-muted-foreground">{t("sidebar.cloudMetrics.speed")}</span>
                <span className="text-amber-200/90">{speedLabel}</span>
              </span>
            </span>
          }
        />

        {billing?.credits && <div className="mt-1 text-[10px] text-muted-foreground">
          {en ? "Available" : "可用"} {micro(billing.credits.availableMicroUsd)} · {en ? "Held" : "预留"} {micro(billing.credits.heldMicroUsd)}
          <p>{en ? "Usage can exceed the hold and leave a negative balance." : "按实际用量结算，费用可能超过预留，余额可能为负。"}</p>
        </div>}
        {!!billing?.unconfirmedCalls && <p className="text-[10px] text-amber-500">
          {en ? `${billing.unconfirmedCalls} calls awaiting a usage receipt` : `尚有 ${billing.unconfirmedCalls} 次调用未确认用量`}
        </p>}
        {billing && billing.recentJobs.length > 0 && (
          <section className="mt-2 border-t border-border/50 pt-2 text-[10px] tabular-nums">
            <h4 className="mb-1 text-muted-foreground">{en ? "Recently metered jobs · USD" : "最近有计量记录的任务 · 美元"}</h4>
            {billing.recentJobs.map(job => (
              <details key={job.jobId} className="py-1">
                <summary className="cursor-pointer">
                  {job.jobId.slice(-8)} · {stateLabel[job.measurementState] ?? stateLabel.legacy}{" "}
                  {job.usageMicroUsd === undefined ? formatUsd(job.costUsd) : micro(job.usageMicroUsd)}
                </summary>
                <p>{en ? "Settled" : "已结算"} {micro(job.settledMicroUsd)}
                  {job.settledAttemptCount > 0 && job.settledAttemptCount < job.attemptCount &&
                    (en ? ` (${job.settledAttemptCount}/${job.attemptCount} attempts)` : `（仅 ${job.settledAttemptCount}/${job.attemptCount} 轮）`)}
                  {" · "}{job.modelCount ?? "—"} {en ? "models" : "个模型"}</p>
                <p>{en ? "Fastest model TTFT" : "模型最快首片"} {job.ttftMs != null ? `${job.ttftMs} ms` : "—"}</p>
                {job.attempts?.map(a => (
                  <p key={a.executionAttempt ?? "legacy"} className="mt-1 text-muted-foreground">
                    {en ? `Attempt ${a.executionAttempt ?? "?"}` : `第 ${a.executionAttempt ?? "?"} 轮`} · {stateLabel[a.measurementState]} {micro(a.usageMicroUsd)}
                    {!!a.unconfirmedCalls && (en ? ` · ${a.unconfirmedCalls} unconfirmed` : ` · ${a.unconfirmedCalls} 次未确认`)}
                    {" · "}{en ? "Settled" : "结算"} {micro(a.settledMicroUsd)}
                  </p>
                ))}
              </details>
            ))}
            <p className="text-muted-foreground">{en ? "— means unknown or unsettled." : "— 表示尚无确定金额或未结算。"}</p>
          </section>
        )}
      </div>
    </div>
  )
})
