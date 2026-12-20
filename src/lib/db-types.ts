import type { Message as PrismaMessage } from "../../generated/prisma/client"

import { parseCitationSummary } from "@/lib/tools/citation-verifier"
import { normalizeSources } from "@/lib/source-metadata"
import type { ChatMessage, RuntimeKeys, ThemeMode } from "@/store/useAgentStore"

/** Sidebar list item — no messages payload (JSON dates are ISO strings) */
export type ConversationSummary = {
  id: string
  title: string
  isPinned: boolean
  createdAt: string
  updatedAt: string
}

export type PaginatedConversations = {
  items: ConversationSummary[]
  nextCursor: string | null
  hasMore: boolean
}

export type MessageMetadata = {
  citation?: import("@/lib/tools/citation-verifier").CitationSummary
  canvas?: { documentId: string; generatedVersion: number }
  sources?: ChatMessage["sources"]
}

/** Full conversation with messages for chat panel hydration */
export type ConversationDetail = ConversationSummary & {
  messages: Array<Omit<PrismaMessage, "createdAt"> & { createdAt: string }>
  activeDocument?: ScholarDocument | null
  messagesNextCursor?: string | null
  messagesHasMore?: boolean
}

export type SettingsResponse = {
  hosted?: boolean
  userId: string
  theme: ThemeMode
  runtimeKeys: RuntimeKeys | null
  updatedAt: string
}

export type SettingsPatchBody = {
  theme?: ThemeMode
  runtimeKeys?: Partial<RuntimeKeys> | null
}

export type ConversationPatchBody = {
  title?: string
  isPinned?: boolean
}

export type CreateMessageBody = {
  id?: string
  role: ChatMessage["role"]
  content: string
  metadata?: MessageMetadata | null
}

export type ScholarDocument = {
  id: string
  conversationId: string
  title: string
  content: string
  version: number
  createdAt: string
  updatedAt: string
}

export type CreateDocumentBody = {
  clientDraftId?: string
  messageId?: string
  title?: string
  content?: string
}

export type PatchDocumentBody = {
  baseVersion: number
  title?: string
  content?: string
}

export function parseMessageMetadata(raw: unknown): MessageMetadata {
  if (!raw || typeof raw !== "object" || Array.isArray(raw)) return {}
  const rec = raw as Record<string, unknown>
  const sources = normalizeSources(rec.sources)
  const citation = parseCitationSummary(rec.citation)
  const canvas = rec.canvas as Record<string, unknown> | undefined
  const metadata: MessageMetadata = sources.length ? { sources } : {}
  if (typeof canvas?.documentId === "string" && /^[a-zA-Z0-9_-]{1,160}$/.test(canvas.documentId) &&
    Number.isSafeInteger(canvas.generatedVersion) && Number(canvas.generatedVersion) > 0) {
    metadata.canvas = { documentId: canvas.documentId, generatedVersion: Number(canvas.generatedVersion) }
  }
  if (citation) metadata.citation = citation
  return metadata
}

export function prismaMessageToChat(m: {
  id: string
  role: string
  content: string
  metadata?: unknown
}): ChatMessage {
  const meta = parseMessageMetadata(m.metadata)
  return {
    id: m.id,
    role: m.role as ChatMessage["role"],
    content: m.content,
    ...(m.role === "assistant" && meta.citation ? { citation: meta.citation } : {}),
    ...(meta.canvas ? { canvas: meta.canvas } : {}),
    ...(meta.sources?.length ? { sources: meta.sources } : {}),
  }
}

export function chatMessageToCreateBody(m: ChatMessage): CreateMessageBody {
  const metadata: MessageMetadata | undefined = m.sources?.length ? { sources: m.sources } : undefined
  return {
    id: m.id,
    role: m.role,
    content: m.content,
    ...(metadata ? { metadata } : {}),
  }
}
