import { isAuthEnabled } from "@/lib/session-auth"

/** Upstream base URLs for /api/proxy/[provider]/... */
export const PROXY_PROVIDER_UPSTREAM: Record<string, string> = {
  deepseek: "https://api.deepseek.com",
  openai: "https://api.openai.com",
  anthropic: "https://api.anthropic.com",
  google: "https://generativelanguage.googleapis.com",
  tavily: "https://api.tavily.com",
  serper: "https://google.serper.dev",
}

export type ProxyAuthResult =
  | { ok: true; userId?: string }
  | { ok: false; status: number; message: string }

function readProxyAccessToken(): string | undefined {
  const raw = process.env.PROXY_ACCESS_TOKEN
  const trimmed = typeof raw === "string" ? raw.trim() : ""
  return trimmed.length > 0 ? trimmed : undefined
}

export function isKnownProxyProvider(provider: string): boolean {
  return Object.prototype.hasOwnProperty.call(PROXY_PROVIDER_UPSTREAM, provider)
}

export function resolveProxyUpstreamUrl(provider: string, pathSegments: string[]): string | null {
  const base = PROXY_PROVIDER_UPSTREAM[provider]
  if (!base) return null
  const suffix = pathSegments.map((s) => encodeURIComponent(s)).join("/")
  return suffix ? `${base}/${suffix}` : base
}

/* ------------------------------------------------------------------ *
 * 请求体上限与上游超时
 *
 * 转发前的 `await req.arrayBuffer()` 没有任何体积上限：App Router 的
 * route handler 不像 Server Actions 有 body 体积兜底。匿名代理开启时，
 * 于是任何人都能用并发的大请求体把进程内存打满。
 * ------------------------------------------------------------------ */

export class ProxyBodyTooLargeError extends Error {
  readonly status = 413 as const
  constructor(
    readonly limitBytes: number,
    readonly seenBytes: number
  ) {
    super(`ProxyBodyTooLarge: ${seenBytes} > ${limitBytes}`)
    this.name = "ProxyBodyTooLargeError"
  }
}

/** 32 MiB：足够容纳超长上下文的多模态请求，又远低于会威胁进程的量级。 */
export const DEFAULT_PROXY_MAX_BODY_BYTES = 32 * 1024 * 1024
/** 上游是 LLM 流式接口，首字节可能很慢；给 2 分钟，但不允许无限挂起。 */
export const DEFAULT_PROXY_UPSTREAM_TIMEOUT_MS = 120_000

function readPositiveIntEnv(name: string): number | null {
  const raw = process.env[name]
  if (typeof raw !== "string") return null
  const n = Number.parseInt(raw.trim(), 10)
  return Number.isFinite(n) && n > 0 ? n : null
}

export function resolveProxyMaxBodyBytes(): number {
  return readPositiveIntEnv("PROXY_MAX_BODY_BYTES") ?? DEFAULT_PROXY_MAX_BODY_BYTES
}

export function resolveProxyUpstreamTimeoutMs(): number {
  return readPositiveIntEnv("PROXY_UPSTREAM_TIMEOUT_MS") ?? DEFAULT_PROXY_UPSTREAM_TIMEOUT_MS
}

/**
 * 上游响应体上限。
 *
 * 请求体在 `readBoundedRequestBody` 已经有上限，但响应体原来直接
 * `new Response(upstreamRes.body, ...)` —— 上游可以往这个进程灌任意大的响应。
 * 上游超时兜住了「挂死」，兜不住「在超时内灌满带宽」。
 * 64 MiB：LLM 流式响应哪怕带 reasoning 也到不了这个量级，
 * 又远低于会威胁进程或带宽预算的量级。
 */
export const DEFAULT_PROXY_MAX_RESPONSE_BYTES = 64 * 1024 * 1024

export function resolveProxyMaxResponseBytes(): number {
  return readPositiveIntEnv("PROXY_MAX_RESPONSE_BYTES") ?? DEFAULT_PROXY_MAX_RESPONSE_BYTES
}

export class ProxyResponseTooLargeError extends Error {
  readonly status = 413
  constructor(maxBytes: number, declaredOrSeen: number) {
    super(`Proxy response too large: ${declaredOrSeen} > ${maxBytes}`)
    this.name = "ProxyResponseTooLargeError"
  }
}

/**
 * 给上游响应体套一个计数外壳：边转发边累加，越界立即取消上游读取。
 *
 * 不能用「先缓冲整份再判断」—— 那等于把无上限响应整体读进内存，
 * 与要解决的问题相同。流式转发 + 计数外壳才是 streaming proxy 的正确形状。
 * 越界时 `controller.error`：此时状态行已经发出（`new Response(body, {status})`
 * 在第一个字节前就提交头部），客户端会看到 200 + 部分 body + 连接错误。
 * 这是可接受的 —— 唯一的替代是缓冲整份再发，而那正是要避免的。
 *
 * 声明值（content-length）的提前判断在调用方做，能给出干净的 413。
 */
export function capUpstreamResponseStream(
  stream: ReadableStream<Uint8Array>,
  maxBytes: number
): ReadableStream<Uint8Array> {
  let total = 0
  let reader: ReadableStreamDefaultReader<Uint8Array> | null = null
  return new ReadableStream<Uint8Array>({
    async start(controller) {
      reader = stream.getReader()
      try {
        for (;;) {
          const { done, value } = await reader.read()
          if (done) break
          if (!value || value.byteLength === 0) continue
          total += value.byteLength
          if (total > maxBytes) {
            await reader.cancel().catch(() => undefined)
            controller.error(new ProxyResponseTooLargeError(maxBytes, total))
            return
          }
          controller.enqueue(value)
        }
        controller.close()
      } catch (e) {
        controller.error(e)
      } finally {
        try {
          reader?.releaseLock()
        } catch {
          // 已取消的 reader 可能不允许重复释放
        }
      }
    },
    cancel(reason) {
      stream.cancel(reason).catch(() => undefined)
    },
  })
}

/** 上游响应的声明体积；不可解析时返回 NaN（交由流式计数外壳兜底）。 */
export function readUpstreamDeclaredContentLength(res: Response): number {
  const raw = res.headers.get("content-length")
  if (raw === null) return Number.NaN
  return Number.parseInt(raw, 10)
}

/**
 * 有界读取请求体。
 *
 * 先看 `content-length` 做快速拒绝（该头部可被伪造，因此只用于提前失败，
 * 不作为放行依据）；随后边读边累加，任一分片越界立即取消剩余读取。
 */
export async function readBoundedRequestBody(
  req: Request,
  maxBytes = resolveProxyMaxBodyBytes()
): Promise<ArrayBuffer> {
  const declaredRaw = req.headers.get("content-length")
  const declared = declaredRaw === null ? Number.NaN : Number.parseInt(declaredRaw, 10)
  if (Number.isFinite(declared) && declared > maxBytes) {
    throw new ProxyBodyTooLargeError(maxBytes, declared)
  }
  if (!req.body) return new ArrayBuffer(0)

  const reader = req.body.getReader()
  const chunks: Uint8Array[] = []
  let total = 0
  try {
    for (;;) {
      const { done, value } = await reader.read()
      if (done) break
      if (!value || value.byteLength === 0) continue
      total += value.byteLength
      if (total > maxBytes) throw new ProxyBodyTooLargeError(maxBytes, total)
      chunks.push(value)
    }
  } catch (e) {
    await reader.cancel().catch(() => undefined)
    throw e
  }

  const out = new Uint8Array(total)
  let offset = 0
  for (const c of chunks) {
    out.set(c, offset)
    offset += c.byteLength
  }
  return out.buffer as ArrayBuffer
}

function readBearerToken(req: Request): string | null {
  const auth = req.headers.get("authorization") ?? req.headers.get("Authorization")
  if (!auth) return null
  const m = auth.match(/^Bearer\s+(.+)$/i)
  return m?.[1]?.trim() ?? null
}

function readProxyTokenHeader(req: Request): string | null {
  return req.headers.get("x-scholarkernel-proxy-token")?.trim() ?? null
}

/** Whether proxy auth must succeed before forwarding. Only when PROXY_ACCESS_TOKEN is explicitly set. */
export function isProxyAuthRequired(): boolean {
  return Boolean(readProxyAccessToken())
}

export async function checkProxyAuth(req: Request): Promise<ProxyAuthResult> {
  if (isAuthEnabled()) {
    const { resolveUserIdFromRequest } = await import("@/lib/auth-user")
    const userId = await resolveUserIdFromRequest(req)
    if (userId) return { ok: true, userId }
    return { ok: false, status: 401, message: "Unauthorized proxy access" }
  }

  const configured = readProxyAccessToken()
  // 未配置 PROXY_ACCESS_TOKEN → 直连降级：放行转发，不阻断工作流
  if (!configured) return { ok: true }

  const presented = readBearerToken(req) ?? readProxyTokenHeader(req)
  if (presented !== configured) {
    return { ok: false, status: 401, message: "Unauthorized proxy access" }
  }
  return { ok: true }
}

export function logProxyRequest(input: {
  provider: string
  path: string
  status: number
  clientIp: string
}) {
  console.info(
    `[proxy] provider=${input.provider} path=/${input.path} status=${input.status} ip=${input.clientIp}`
  )
}
