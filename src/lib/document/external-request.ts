export type ExternalRequestGuard = {
  signal?: AbortSignal
  beforeRequest?: () => Promise<void>
}

/** A missing authorization decision is not a provider failure and cannot trigger a transport retry. */
export class ProjectPolicyChanged extends Error {
  constructor() { super("ProviderPolicyChanged") }
}

export async function checkExternalRequest(guard: ExternalRequestGuard) {
  guard.signal?.throwIfAborted()
  try {
    await guard.beforeRequest?.()
  } catch {
    guard.signal?.throwIfAborted()
    throw new ProjectPolicyChanged()
  }
  guard.signal?.throwIfAborted()
}
