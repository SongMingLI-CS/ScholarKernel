import { expect, it, vi } from "vitest"
import { useAgentStore, conversationReady, selectChatProvider, selectReferences } from "@/store/useAgentStore"
import { useLibrary } from "@/store/library"

const { load, list, settings, patch, document } = vi.hoisted(() => ({ document: vi.fn(), load: vi.fn(), list: vi.fn(), settings: vi.fn(), patch: vi.fn() }))
vi.mock("../conversation-api", async importOriginal => ({
  ...await importOriginal<typeof import("../conversation-api")>(), fetchConversation: load, fetchDocument: document,
  fetchConversations: list, fetchSettings: settings, patchSettings: patch,
}))

it("rejects stale A-B-A responses and allows retry of failed and empty conversations", async () => {
  const get = useAgentStore.getState
  const actions = get().actions
  useAgentStore.setState(s => ({ conversations: { ...s.conversations, cloudReady: true } }))
  let release!: (detail: unknown) => void
  let reject!: (reason: Error) => void
  load.mockImplementationOnce(() => new Promise(r => { release = r }))
    .mockImplementationOnce(() => new Promise((_, r) => { reject = r }))
    .mockResolvedValueOnce({ id: "A", messages: [{ id: "new", role: "assistant", content: "new" }] })
  const first = actions.switchConversation("A")
  const second = actions.switchConversation("B")
  expect(conversationReady(get())).toBe(false)
  expect(get().chat.messages).toEqual([])
  await actions.switchConversation("A")
  release({ id: "A", messages: [{ id: "old", role: "assistant", content: "old" }] })
  reject(new Error("stale"))
  await Promise.all([first, second])
  expect(get().chat.messages[0]?.id).toBe("new")
  expect(conversationReady(get())).toBe(true)
  load.mockRejectedValueOnce(new Error("unavailable")).mockResolvedValueOnce({ id: "B", messages: [] })
  await actions.switchConversation("B")
  expect(get().conversations.phase).toBe("failed")
  expect(get().chat.messages).toEqual([])
  await actions.switchConversation("B")
  expect(get().conversations.loadedId).toBe("B")
  expect(conversationReady(get())).toBe(true)
  actions.patchBehaviorSettings({ localOnly: true })
  expect(get().conversations.currentId).toBeNull()
  await actions.switchConversation("A")
  expect(get().conversations.currentId).toBeNull()
  actions.clearSession()
  expect(conversationReady(get())).toBe(false)
})

it("moves a captured selection to its conversation without overwriting the next choice", () => {
  const lib = useLibrary.getState()
  lib.select(null, "A")
  lib.select("other", "B")
  lib.select(null, "C")
  lib.transferNew("created", "A")
  expect(useLibrary.getState().projects).toMatchObject({ created: "A", other: "B", "": "C" })
  lib.clear()
  expect(useLibrary.getState().projects).toEqual({})
})

it("ignores an obsolete actor, list response and pending settings sync after logout", async () => {
  vi.useFakeTimers()
  const get = useAgentStore.getState
  const { actions } = get()
  actions.clearSession()
  const oldSettings = Promise.withResolvers<{ userId: string; theme: string }>()
  const oldList = Promise.withResolvers<{ id: string }[]>()
  settings.mockReturnValueOnce(oldSettings.promise).mockResolvedValueOnce({ userId: "new", theme: "dark" })
  list.mockResolvedValueOnce([{ id: "old" }]).mockReturnValueOnce(oldList.promise).mockResolvedValueOnce([{ id: "new" }])
  try {
    const pending = actions.initializeCloud()
    const refresh = actions.fetchConversationsList()
    vi.stubGlobal("window", { location: { search: "" } })
    actions.setDraft("server:old", "private draft")
    actions.setTheme("light")
    actions.clearSession()
    await actions.initializeCloud()
    oldSettings.resolve({ userId: "old", theme: "light" })
    oldList.resolve([{ id: "old" }])
    await Promise.all([pending, refresh])
    await vi.advanceTimersByTimeAsync(500)
    expect(patch).not.toHaveBeenCalled()
    expect(get().actorId).toBe("new")
    expect(get().settings.theme).toBe("dark")
    expect(get().conversations.items).toEqual([{ id: "new" }])
    expect(get().drafts).toEqual({})
  } finally {
    vi.unstubAllGlobals()
    vi.useRealTimers()
    actions.clearSession()
  }
})

it("keeps each memory document separate and drops local input on reset without changing its save mode", async () => {
  const get = useAgentStore.getState
  const { actions } = get()
  useAgentStore.setState(s => ({ conversations: { ...s.conversations, cloudReady: true } }))
  actions.patchBehaviorSettings({ localOnly: true })
  actions.setDraft("memory", "draft")
  const add = (content: string) => {
    actions.applyScholarCanvasStream({ title: "same", content, complete: true })
    return get().canvas.activeDocument!.id
  }
  const a = add("doc A")
  const b = add("doc B")
  expect(a).not.toEqual(b)
  actions.updateCanvasContent("late A", a)
  expect(get().canvas.activeDocument?.content).toBe("doc B")
  actions.updateCanvasContent("edited B", b)
  expect(await actions.openDocument(a)).toBe(true)
  expect(get().canvas.activeDocument?.content).toBe("doc A")
  expect(await actions.openDocument(b)).toBe(true)
  expect(get().canvas.activeDocument?.content).toBe("edited B")
  const { settings: config } = get()
  actions.importConfig({ settings: { ...config, behavior: { ...config.behavior, localOnly: false } } })
  expect(get().settings.behavior.localOnly).toBe(true)
  actions.clearAllLocalData()
  expect(get().settings.behavior.localOnly).toBe(true)
  expect(get().canvas.memoryDocuments).toBeUndefined()
  expect(await actions.openDocument(b)).toBe(false)
  expect(actions.hasDrafts()).toBe(false)
  actions.clearSession()
})

it("never reopens a detail after a change of identity or a local reset", async () => {
  const get = useAgentStore.getState
  const { actions } = get()
  actions.patchBehaviorSettings({ localOnly: false })
  for (const clear of [actions.clearSession, actions.clearAllLocalData]) {
    useAgentStore.setState(s => ({ conversations: { ...s.conversations, cloudReady: true } }))
    const oldDetail = Promise.withResolvers<unknown>()
    load.mockReturnValueOnce(oldDetail.promise)
    const pending = actions.switchConversation("old")
    actions.setDraft("server:old", "draft")
    useLibrary.getState().select("old", "project")
    clear()
    oldDetail.resolve({ id: "old", messages: [{ id: "old", role: "assistant", content: "obsolete" }] })
    await pending
    expect(get().chat.messages).toEqual([])
    expect(get().conversations.loadedId).toBeNull()
    expect(get().drafts).toEqual({})
    expect(useLibrary.getState().projects).toEqual({})
  }
  actions.clearSession()
})

it("keeps references and unsent text together until the matching job receipt, without clearing newer edits", async () => {
  const get = useAgentStore.getState
  const { actions } = get()
  actions.clearSession()
  actions.patchBehaviorSettings({ localOnly: false })
  useAgentStore.setState(s => ({ conversations: { ...s.conversations, cloudReady: true } }))
  const { parseCitations } = await import("../utils/citation-parser")
  const refs = parseCitations("@article{a, title={Only for conversation A}}")
  expect(refs).toHaveLength(1)
  actions.setAttachedReferences(refs)
  expect(actions.hasDrafts()).toBe(true)
  actions.setDraft("server:", "one")
  load.mockResolvedValueOnce({ id: "a", messages: [] }).mockResolvedValueOnce({ id: "b", messages: [] })
    .mockResolvedValueOnce({ id: "a", messages: [] })
  await actions.switchConversation("a")
  actions.markDraftSubmitted("server:", "a", "job1", "one", refs)
  expect(get().drafts).toEqual({ "server:a": "one" })
  actions.resolveSubmittedDraft("a", "job1", false)
  expect(selectReferences(get())).toBe(refs)
  actions.markDraftSubmitted("server:a", "a", "job2", "one", refs)
  actions.setDraft("server:a", "newer")
  await actions.switchConversation("b")
  expect(selectReferences(get())).toEqual([])
  actions.resolveSubmittedDraft("a", "job2", true)
  await actions.switchConversation("a")
  expect(selectReferences(get())).toBe(refs)
  expect(get().drafts["server:a"]).toBe("newer")
  actions.markDraftSubmitted("server:a", "a", "job3", "newer", refs)
  actions.resolveSubmittedDraft("a", "job3", true)
  expect(actions.hasDrafts()).toBe(false)
  expect(selectReferences(get())).toEqual([])
  actions.setAttachedReferences(refs)
  actions.patchBehaviorSettings({ localOnly: true })
  expect(selectReferences(get())).toEqual([])
  actions.clearSession()
  expect(get().draftReferences).toEqual({})
  expect(get().submittedDrafts).toEqual({})
})

it("ignores a late document load after dismissing the picker or closing a previous canvas", async () => {
  const get = useAgentStore.getState
  const { actions } = get()
  actions.clearSession()
  actions.patchBehaviorSettings({ localOnly: false })
  useAgentStore.setState(s => ({ conversations: { ...s.conversations, cloudReady: true } }))
  load.mockResolvedValueOnce({ id: "a", messages: [] })
  await actions.switchConversation("a")
  try {
    for (const cancel of ["picker", "canvas"]) {
      const wait = Promise.withResolvers<unknown>()
      document.mockReturnValueOnce(wait.promise)
      const controller = new AbortController()
      const selecting = actions.openDocument("d", undefined, controller.signal)
      if (cancel === "picker") controller.abort()
      else actions.closeCanvas()
      wait.resolve({ id: "d", conversationId: "a", version: 1, title: "D", content: "delayed" })
      expect(await selecting).toBe(false)
      expect(get().canvas.canvasOpen).toBe(false)
    }
  } finally { actions.clearSession() }
})

it("reopens every queued or failed draft without network, including unsaved copies, only for the loaded conversation", async () => {
  vi.useFakeTimers()
  const get = useAgentStore.getState
  const { actions } = get()
  actions.clearSession()
  actions.patchBehaviorSettings({ localOnly: false })
  useAgentStore.setState(s => ({ conversations: { ...s.conversations, cloudReady: true } }))
  load.mockResolvedValueOnce({ id: "a", messages: [] }).mockResolvedValueOnce({ id: "b", messages: [] })
    .mockResolvedValueOnce({ id: "a", messages: [] })
  const draft = (id: string) => ({ id, conversationId: "a", version: 2, content: "old", title: "same" })
  try {
    await actions.switchConversation("a")
    for (const id of ["one", "two"]) {
      document.mockResolvedValueOnce(draft(id))
      await actions.openDocument(id)
      actions.updateCanvasContent("offline-" + id, id)
      actions.closeCanvas()
    }
    expect(get().pendingCanvases.map(d => d.id)).toEqual(["one", "two"])
    expect(actions.openPendingCanvas("one")).toBe(true)
    expect(get().canvas.activeDocument?.content).toBe("offline-one")
    actions.copyCanvas()
    const copy = get().canvas.activeDocument!.id
    expect(copy).toMatch(/^local-/)
    actions.closeCanvas()
    expect(get().pendingCanvases.map(d => d.id)).toEqual(["two", copy])
    await actions.switchConversation("b")
    expect(get().pendingCanvases).toEqual([])
    expect(actions.openPendingCanvas(copy)).toBe(false)
    await actions.switchConversation("a")
    expect(actions.openPendingCanvas("two")).toBe(true)
    expect(get().canvas.activeDocument?.content).toBe("offline-two")
    expect(actions.openPendingCanvas(copy)).toBe(true)
    expect(get().canvas.activeDocument?.content).toBe("offline-one")
    expect(document).toHaveBeenCalledTimes(2)
    actions.patchBehaviorSettings({ localOnly: true })
    expect(get().pendingCanvases).toEqual([])
    expect(actions.openPendingCanvas(copy)).toBe(false)
    actions.clearSession()
    expect(get().pendingCanvases).toEqual([])
    expect(actions.hasDrafts()).toBe(false)
  } finally {
    actions.clearSession()
    actions.patchBehaviorSettings({ localOnly: false })
    vi.useRealTimers()
  }
})

it("shows and invokes the same memory provider without replacing the saved server selection", () => {
  const get = useAgentStore.getState
  const { actions } = get()
  const previous = get().providers.active
  const localOnly = get().settings.behavior.localOnly
  try {
    actions.setActiveProvider({ providerId: "openai", model: "server-choice", baseUrl: "https://example.invalid" })
    const selected = get().providers.active
    actions.patchBehaviorSettings({ localOnly: true })
    const shown = selectChatProvider(get())
    expect(shown).toMatchObject({ providerId: "ollama", model: "llama3.1", baseUrl: "http://localhost:11434" })
    expect(selectChatProvider(get())).toBe(shown)
    expect(get().providers.active).toBe(selected)
    actions.patchBehaviorSettings({ localOnly: false })
    expect(selectChatProvider(get())).toBe(selected)
    actions.patchBehaviorSettings({ localOnly: true })
    actions.setActiveProvider({ providerId: "ollama", model: "local-choice", baseUrl: "http://127.0.0.1:58888" })
    expect(selectChatProvider(get()).model).toBe("local-choice")
  } finally {
    actions.setActiveProvider(previous)
    actions.patchBehaviorSettings({ localOnly })
  }
})
