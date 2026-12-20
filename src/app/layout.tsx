import { connection } from "next/server"
import type { Metadata, Viewport } from "next"
import type { ReactNode } from "react"

import "./globals.css"
import "katex/dist/katex.min.css"

export const viewport: Viewport = {
  width: "device-width",
  initialScale: 1,
  interactiveWidget: "resizes-content",
}

export const metadata: Metadata = {
  title: "ScholarKernel-Agent",
  description: "Privacy-first, edge-cloud collaborative productivity terminal.",
}

export default async function RootLayout({ children }: Readonly<{ children: ReactNode }>) {
  await connection()
  return (
    <html lang="zh-CN" suppressHydrationWarning={true}>
      <body className="h-dvh overflow-hidden bg-background font-sans text-foreground antialiased">
        {children}
      </body>
    </html>
  )
}
