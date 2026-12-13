
import { appPath } from "@/lib/app-path"
import { type NextRequest, NextResponse } from "next/server"
import { getToken } from "next-auth/jwt"

import {
  isAuthEnabledInMiddleware,
  isProtectedPath,
  isPublicPath,
  unauthorizedJsonBody,
} from "@/lib/middleware-auth"

function readAuthSecret(): string | undefined {
  const raw =
    process.env.AUTH_SECRET ??
    process.env.NEXTAUTH_SECRET ??
    process.env.AUTH_SESSION_SECRET ??
    process.env.ENCRYPTION_SECRET
  const trimmed = typeof raw === "string" ? raw.trim() : ""
  return trimmed.length > 0 ? trimmed : undefined
}

function pageResponse(req: NextRequest) {
  if (req.nextUrl.pathname.startsWith("/api/")) return NextResponse.next()
  const nonce = btoa(String.fromCharCode(...crypto.getRandomValues(new Uint8Array(16))))
  const dev = process.env.NODE_ENV === "development"
  const csp = [
    "default-src 'self'",
    `script-src 'self' 'nonce-${nonce}' 'strict-dynamic'${dev ? " 'unsafe-eval'" : ""}`,
    "style-src 'self' 'unsafe-inline'", "img-src 'self' data: blob: https:",
    "font-src 'self' data:", "worker-src 'self' blob:", "frame-src 'self' blob:",
    "connect-src 'self' https: wss: http://localhost:* http://127.0.0.1:* ws://localhost:* ws://127.0.0.1:*",
    "object-src 'none'", "base-uri 'self'", "form-action 'self'", "frame-ancestors 'none'",
  ].join("; ")
  const headers = new Headers(req.headers)
  headers.set("Content-Security-Policy", csp)
  const response = NextResponse.next({ request: { headers } })
  response.headers.set("Content-Security-Policy", csp)
  return response
}

export async function middleware(req: NextRequest) {
  if (process.env.SK_DRAINING && req.nextUrl.pathname !== "/api/health/live") return new NextResponse(null, { status: 503 })
  if (!isAuthEnabledInMiddleware()) {
    return pageResponse(req)
  }

  const { pathname } = req.nextUrl
  if (isPublicPath(pathname) || !isProtectedPath(pathname)) {
    return pageResponse(req)
  }

  const secret = readAuthSecret()
  const token = secret ? await getToken({ req, secret, secureCookie: req.nextUrl.protocol === "https:" }) : null
  if (token?.sub) {
    return pageResponse(req)
  }

  if (pathname.startsWith("/api/")) {
    return NextResponse.json(unauthorizedJsonBody, { status: 401 })
  }

  const login = new URL(appPath("/login"), req.nextUrl.origin)
  const callback = `${pathname}${req.nextUrl.search}`
  if (callback && callback !== "/login") {
    login.searchParams.set("callbackUrl", callback)
  }
  return NextResponse.redirect(login)
}

export const config = {
  // `/api/:path*` 让中间件覆盖全部 API —— 具体哪些是公开的由
  // `isPublicPath()` 判定（`/api/auth/*`、`/api/health`），其余默认要求登录。
  matcher: [
    "/",
    "/login",
    "/api/:path*",
    "/dashboard",
    "/dashboard/:path*",
    "/workspace",
    "/workspace/:path*",
  ],
}
