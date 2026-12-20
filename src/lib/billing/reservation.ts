import type { JobSubmission } from "../agent-job-protocol"
import { calculateTokenCostMicroUsd, PRICE_VERSION } from "./token-pricing"

type Context = Pick<JobSubmission, "chatHistory" | "inference">
type Route = Pick<JobSubmission["provider"], "model" | "providerId">

// The conservative allowance belongs to the reservation, never the SDK call.
const minimumHoldTokens = 8192
export function outputTokenLimit(maxTokens: number | undefined) {
  const configured = typeof maxTokens === "number" && Number.isFinite(maxTokens) ? Math.floor(maxTokens) : 1024
  return Math.max(1, Math.min(configured, 131072))
}

export function estimateJobHold(userInput: string, config: Context) {
  const contextChars = userInput.trim().length + (config.chatHistory?.reduce((n, turn) => n + turn.content.length, 0) ?? 0)
  return Math.max(config.inference?.maxTokens ?? 0, minimumHoldTokens) + Math.ceil(contextChars / 2)
}

export function estimateJobCredits(model: string, estimatedTokens: number) {
  return 10_000n + calculateTokenCostMicroUsd(model, estimatedTokens, estimatedTokens) * 4n
}

export function reservationFor(userInput: string, provider: Route, config: Context, attempt: number) {
  const held = estimateJobCredits(provider.model, estimateJobHold(userInput, config))
  return {
    model: provider.model.trim(), providerId: provider.providerId, attempt,
    heldMicroUsd: String(held), maxOutputTokens: outputTokenLimit(config.inference?.maxTokens),
    hardCap: false, priceVersion: PRICE_VERSION,
  }
}

export type Reservation = ReturnType<typeof reservationFor>

// Explicit acknowledgement of these terms, never an authorization token.
// The server independently prices the accepted input under the account lock.
export function reservationHeader(q: Reservation) {
  return [q.priceVersion, q.providerId, encodeURIComponent(q.model), q.attempt, q.heldMicroUsd,
    q.maxOutputTokens, q.hardCap ? "capped" : "actual"].join(":")
}

export class ReservationRequired extends Error {
  constructor(readonly reservation: Reservation) { super("ReservationRequired") }
}

export function requireReservation(quote: Reservation, header: string | null) {
  if (header !== reservationHeader(quote)) throw new ReservationRequired(quote)
}

export type AcceptedRun = Omit<JobSubmission, "userInput" | "provider"> & {
  meteringVersion?: number
  reservation?: Reservation
}

// Used on initial dispatch, lease takeover and after approval. A durable completed handoff
// takes the separate settlement-only path and must remain recoverable during a billing pause.
export function checkAcceptedTerms(
  input: string, provider: Route, run: AcceptedRun, attempt: number, hosted: boolean, approved: boolean,
) {
  const prior = run.reservation
  if (run.meteringVersion === undefined && prior === undefined) return // Already accepted on the legacy tariff.
  if (run.meteringVersion !== 1 || hosted !== (prior !== undefined)) throw new Error("BillingTermsChanged")
  if (!hosted) return
  if (!approved) throw new Error("HostedChargesPaused")
  const current = reservationFor(input, provider, run, attempt)
  if (!prior || prior.hardCap !== false || prior.model !== current.model || prior.providerId !== current.providerId ||
      prior.attempt !== current.attempt || prior.heldMicroUsd !== current.heldMicroUsd ||
      prior.priceVersion !== current.priceVersion || prior.maxOutputTokens !== current.maxOutputTokens) {
    throw new Error("BillingTermsChanged")
  }
}

export function reservationText(q: Reservation, lang: "zh" | "en") {
  const digits = q.heldMicroUsd.padStart(7, "0")
  const amount = "USD " + digits.slice(0, -6) + "." + digits.slice(-6)
  const route = q.providerId + " / " + q.model + " · " + q.priceVersion
  return lang === "en"
    ? `${route}\nAttempt ${q.attempt} will reserve ${amount}. Each model request allows up to ${q.maxOutputTokens} output tokens. A job may make multiple calls. Actual charges can exceed this reservation and leave a negative balance. Continue?`
    : `${route}\n第 ${q.attempt} 轮预计预留 ${amount}。每次模型请求最多输出 ${q.maxOutputTokens} 个 Token，一轮可能调用多次。按实际用量结算，费用可能高于预留金额，余额可能为负。确认继续吗？`
}
