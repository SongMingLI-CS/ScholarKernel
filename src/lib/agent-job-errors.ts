import { truncateUtf16 } from "@/lib/text-truncate"

/**
 * 脱敏必须覆盖**现实的 key 形状**，而不只是「sk- 后面全是字母数字」。
 * 现代 provider 的 key 中间带连字符：`sk-proj-…`（OpenAI）、`sk-ant-api03-…`（Anthropic）、
 * `sk-or-v1-…`（OpenRouter）—— 这些正好卡在 `-` 处让旧正则匹配失败，
 * 而错误消息会连同 key 一起写进 AgentJob.errorMessage 并显示在面板上。
 */
const SECRET_PATTERNS = [
  /sk-(?:proj|ant|or|live|test|svcacct)-[A-Za-z0-9_-]{8,}/gi,
  /sk-[a-zA-Z0-9]{8,}/gi,
  /tvly-(?:dev|prod)?-?[A-Za-z0-9_-]{8,}/gi,
  /AIza[0-9A-Za-z_-]{16,}/g,
  /gsk_[A-Za-z0-9]{16,}/g,
  /Bearer\s+[a-zA-Z0-9._-]+/gi,
  /api[_-]?key[=:]\s*["']?[\w-]+/gi,
]

export type SerializedAgentJobError = {
  errorMessage: string
  errorStack: string
}

export function sanitizeAgentErrorText(text: string, maxLen = 4000): string {
  let out = text
  for (const re of SECRET_PATTERNS) {
    out = out.replace(re, "[redacted]")
  }
  return truncateUtf16(out, maxLen, "…")
}

export function stackPreview(stack: string | undefined, lines = 5): string {
  if (!stack?.trim()) return ""
  return sanitizeAgentErrorText(
    stack
      .split("\n")
      .slice(0, lines)
      .join("\n")
      .trim()
  )
}

export function serializeAgentJobError(e: unknown): SerializedAgentJobError {
  if (e instanceof Error) {
    return {
      errorMessage: sanitizeAgentErrorText(e.message || "Unknown error"),
      errorStack: stackPreview(e.stack),
    }
  }
  const message = sanitizeAgentErrorText(String(e))
  return { errorMessage: message, errorStack: "" }
}

export function canResumeFailure(message: string | null) {
  return message !== "EvidenceChanged" && message !== "UnverifiedCompletion"
}

const jobFailures = {
  UnverifiedCompletion: ["无法确认暂存回答已完成，未发布文稿。请核对已发生用量并新建任务。", "The staged answer could not be verified. Check recorded usage and start a new task."],
  EvidenceChanged: ["项目证据或引用映射已变化，请新建任务重新生成。", "Evidence changed. Start a new task to regenerate."],
  ProviderNotAllowed: ["当前组织未授权所需模型。请检查模型设置。", "The required model is not allowed. Check your model settings."],
  MissingApiKey: ["缺少模型凭据，请检查模型设置。", "Model credentials are missing. Check settings."],
  OutputTruncated: ["回答已达到输出上限，未保存为完整结果。请缩小范围或调整上限后重新生成。", "Output limit reached. Narrow the request or change the limit."],
  NoEvidence: ["未找到可引用的证据。请调整检索词或补充文献。", "No citable evidence. Refine the query or add sources."],
  IncompleteOutput: ["模型未返回完整回答，未发布草稿。请检查模型状态后再试。", "Incomplete model response. No draft was published."],
  AgentJobTimedOut: ["任务已超时。继续前请核对已完成步骤和费用。", "Task timed out. Check completed steps and charges before resuming."],
  UsageAccountingUnavailable: ["用量记录未确认，请先核对用量。", "Usage recording was not confirmed. Check usage before resuming."],
  HostedChargesPaused: ["托管收费已暂停，本轮已按记录结算。请核对费用后再继续。", "Hosted billing paused. Check recorded charges before resuming."],
  BillingTermsChanged: ["计费条件已变化，本轮未继续调用模型。请核对费用与新预留后再继续。", "Billing terms changed. Check prior charges and the new hold before resuming."],
  HostedChargesDisabled: ["当前未开放托管收费任务，本次未受理。", "Paid hosted jobs are disabled. No new job was accepted."],
  JobQueueDisabled: ["当前未启用任务队列，本次未受理。", "The job queue is disabled. No new job was accepted."],
  UnapprovedPrice: ["模型尚无已批准的计价规则，请选择已定价的模型。", "Select a model with an approved price."],
  AgentJobExecutionFailed: ["任务执行失败，请重试。", "The task failed. Please try again."],
}

export function publicFailureCode(error: unknown) {
  const value = error instanceof Error ? error.message : ""
  if (value === "IncompleteOutput:length") return "OutputTruncated"
  if (value === "IncompleteOutput:no_evidence") return "NoEvidence"
  if (value.startsWith("IncompleteOutput:")) return "IncompleteOutput"
  return Object.hasOwn(jobFailures, value) ? value : "AgentJobExecutionFailed"
}

export function jobFailureText(code: string, english: boolean) {
  const key = Object.hasOwn(jobFailures, code) ? code as keyof typeof jobFailures : "AgentJobExecutionFailed"
  return jobFailures[key][english ? 1 : 0]
}
