import { apiFetch } from "@/lib/api-fetch"
import type {
  ConversationDetail, CreateDocumentBody, PatchDocumentBody, ScholarDocument,
  ConversationSummary,
  CreateMessageBody,
  PaginatedConversations,
  SettingsPatchBody,
  SettingsResponse,
} from "@/lib/db-types"
import { chatMessageToCreateBody } from "@/lib/db-types"
import type { ChatMessage, RuntimeKeys, ThemeMode } from "@/store/useAgentStore"

export { ApiUnauthorizedError, isApiUnauthorizedError } from "@/lib/api-fetch"

export async function fetchConversations(): Promise<ConversationSummary[]> {
  return apiFetch<ConversationSummary[]>("/api/conversations")
}

export async function fetchConversationsPage(input?: {
  limit?: number
  cursor?: string | null
}): Promise<PaginatedConversations> {
  const qp = new URLSearchParams()
  qp.set("limit", String(input?.limit ?? 50))
  if (input?.cursor) qp.set("cursor", input.cursor)
  return apiFetch<PaginatedConversations>(`/api/conversations?${qp.toString()}`)
}

export async function createConversation(): Promise<ConversationSummary> {
  return apiFetch<ConversationSummary>("/api/conversations", { method: "POST" })
}

export async function fetchConversation(
  id: string,
  opts?: { msgLimit?: number; msgCursor?: string | null; includeCanvas?: boolean }
): Promise<ConversationDetail> {
  const qp = new URLSearchParams()
  if (opts?.msgLimit) qp.set("msgLimit", String(opts.msgLimit))
  if (opts?.msgCursor) qp.set("msgCursor", opts.msgCursor)
  if (opts?.includeCanvas) qp.set("canvas", "1")
  const qs = qp.toString()
  return apiFetch<ConversationDetail>(`/api/conversations/${id}${qs ? `?${qs}` : ""}`)
}

export async function patchConversation(
  id: string,
  patch: { title?: string; isPinned?: boolean }
): Promise<ConversationSummary> {
  return apiFetch<ConversationSummary>(`/api/conversations/${id}`, {
    method: "PATCH",
    body: JSON.stringify(patch),
  })
}

export async function deleteConversation(id: string): Promise<void> {
  await apiFetch<void>(`/api/conversations/${id}`, { method: "DELETE" })
}

export async function appendMessage(conversationId: string, message: CreateMessageBody): Promise<void> {
  await apiFetch(`/api/conversations/${conversationId}/messages`, {
    method: "POST",
    body: JSON.stringify(message),
  })
}

export async function clearConversationMessages(conversationId: string): Promise<void> {
  await apiFetch<void>(`/api/conversations/${conversationId}/messages`, { method: "DELETE" })
}

export async function upsertMessageContent(
  conversationId: string,
  message: ChatMessage
): Promise<void> {
  await appendMessage(conversationId, chatMessageToCreateBody(message))
}

export function fetchDocument(conversationId: string, docId: string, signal?: AbortSignal) {
  const timeout = AbortSignal.timeout(15_000)
  return apiFetch<ScholarDocument>(`/api/conversations/${encodeURIComponent(conversationId)}/documents/${encodeURIComponent(docId)}`,
    { cache: "no-store", signal: signal ? AbortSignal.any([signal, timeout]) : timeout })
}

export function listDocuments(conversationId: string, cursor?: string) {
  const params = new URLSearchParams(cursor ? { cursor } : {})
  return apiFetch<{ items: Omit<ScholarDocument, "content" | "createdAt">[]; nextCursor: string | null }>(
    `/api/conversations/${encodeURIComponent(conversationId)}/documents?${params}`)
}

export async function createDocument(
  conversationId: string,
  body: CreateDocumentBody
): Promise<import("@/lib/db-types").ScholarDocument> {
  return apiFetch(`/api/conversations/${conversationId}/documents`, {
    signal: AbortSignal.timeout(15_000),
    method: "POST",
    body: JSON.stringify(body),
  })
}

export async function patchDocument(
  conversationId: string,
  docId: string,
  patch: PatchDocumentBody
): Promise<import("@/lib/db-types").ScholarDocument> {
  return apiFetch(`/api/conversations/${conversationId}/documents/${docId}`, {
    signal: AbortSignal.timeout(15_000),
    method: "PATCH",
    body: JSON.stringify(patch),
  })
}

export async function fetchSettings(): Promise<SettingsResponse> {
  return apiFetch<SettingsResponse>("/api/settings")
}

export async function patchSettings(patch: SettingsPatchBody): Promise<SettingsResponse> {
  return apiFetch<SettingsResponse>("/api/settings", {
    method: "PATCH",
    body: JSON.stringify(patch),
  })
}

export async function syncRuntimeKeysToCloud(keys: Partial<RuntimeKeys> | null): Promise<void> {
  await patchSettings({ runtimeKeys: keys })
}

export async function syncThemeToCloud(theme: ThemeMode): Promise<void> {
  await patchSettings({ theme })
}
