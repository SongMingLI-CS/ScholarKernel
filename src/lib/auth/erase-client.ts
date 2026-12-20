import { appPath } from "@/lib/app-path"

type ErasureResult = { status: "erased" | "expired" | "blocked" | "unknown"; message: string }
const uncertain: ErasureResult = {
  status: "unknown", message: "尚未确认删除结果。请先刷新页面核对登录状态和账户数据，必要时联系管理员，避免重复提交。",
}

/** No automatic retries. A lost response can follow a committed deletion. */
export async function requestAccountErasure(): Promise<ErasureResult> {
  try {
    const response = await fetch(appPath("/api/account"), {
      method: "DELETE", headers: { "X-Confirm-Erasure": "delete" },
      redirect: "error", cache: "no-store", signal: AbortSignal.timeout(30_000),
    })
    if (response.status === 204) return { status: "erased", message: "" }
    if (response.status === 401) return { status: "expired", message: "登录状态已失效，请重新登录核对账户状态。" }
    if (response.status !== 202 && response.status !== 409) return uncertain
    const body = await response.json().catch(() => null)
    if (response.status === 202) {
      const detail = [
        body?.cleanupPending && "文件正在后台清理。",
        body?.signOutPending && "服务器会话已移除，请关闭其他已登录的页面。",
      ].filter(Boolean).join("")
      return { status: "erased", message: "账户已删除。" + detail }
    }
    if (body?.code === "AccountInUse") {
      return { status: "blocked", message: "尚未删除账户。请先结束活跃任务并移交所拥有的团队。" }
    }
    if (body?.code === "PaymentReviewPending") {
      const time = typeof body.retryAt === "string" ? Date.parse(body.retryAt) : NaN
      const after = Number.isFinite(time)
        ? "，或在 " + new Date(time).toLocaleString("zh-CN", { timeZoneName: "short" }) + " 后"
        : ""
      return { status: "blocked", message: "尚未删除账户。有待核对的付款，新充值已暂停。请在付款核对完成后" +
        after + "重新申请删除。如有扣款疑问，请联系管理员人工核对。" }
    }
    return { status: "blocked", message: "账户删除请求未被受理，请刷新后核对账户状态。" }
  } catch {
    return uncertain
  }
}
