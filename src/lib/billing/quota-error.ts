export class QuotaExceededError extends Error {
  readonly code = 402 as const
  constructor(message = "您的免费学术配额已耗尽，请升级商业套餐。") {
    super(message)
    this.name = "QuotaExceededError"
  }
}
