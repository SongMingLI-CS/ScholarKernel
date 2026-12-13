import { expect, it, vi } from "vitest"
import { resolveSafeCallbackPath } from "../api-fetch"
import { verifyCitations } from "../tools/citation-verifier"
import { normalizeScholarlyHits } from "../tools/scholarly-sources"
import { ModelRouter } from "../llm/model-router"
import { parseRoomName } from "../collaboration/room"

it("returns an app-relative callback exactly once and blocks normalized redirects", () => {
  vi.stubEnv("NEXT_PUBLIC_BASE_PATH", "/scholar")
  try {
    const origin = "https://example.test"
    expect(resolveSafeCallbackPath("/scholar/workspace?q=a", origin)).toBe("/workspace?q=a")
    expect(resolveSafeCallbackPath("/scholar//outside.test", origin)).toBe("/")
    expect(resolveSafeCallbackPath("/scholar/login", origin)).toBe("/")
  } finally { vi.unstubAllEnvs() }
})

it("maps source metadata and flags only unsupported evidence", () => {
  const sources = normalizeScholarlyHits("crossref", { message: { items: [
    { title: ["Grounding"], DOI: "10.1000/Test", author: [{ family: "Wang", given: "Li" }], issued: { "date-parts": [[2021]] } },
  ] } })
  expect(sources[0]).toMatchObject({ doi: "10.1000/test", year: 2021, authors: ["Li Wang"] })
  const result = verifyCitations("Test [1, 3] 10.1000/Test and 10.5555/bad.", sources)
  expect(result.unsupported).toEqual(["[3]", "10.5555/bad"])
  expect(result.score).toBe(0.5)
})

it("opens a circuit after repeated upstream errors and retries after cooldown", async () => {
  let now = 100
  const router = new ModelRouter(() => now)
  const primary = { providerId: "openai", model: "a" } as const
  const backup = { providerId: "deepseek", model: "b" } as const
  const call = vi.fn(async (target: typeof primary | typeof backup) => {
    if (target === primary) throw Object.assign(new Error("busy"), { statusCode: 429 })
    return target.model
  })
  for (let i = 0; i < 4; i++) expect(await router.run([primary, backup], call)).toBe("b")
  expect(call.mock.calls.filter(([target]) => target === primary)).toHaveLength(3)
  now += 61_000
  await router.run([primary, backup], call)
  expect(call.mock.calls.filter(([target]) => target === primary)).toHaveLength(4)
})

it("only accepts canonical collaboration document identifiers", () => {
  expect(parseRoomName("document:doc-01")).toBe("doc-01")
  expect(parseRoomName("document:../doc")).toBeNull()
  expect(parseRoomName("document:")).toBeNull()
})

it("keeps OAuth off in single-admin mode even if old OAuth settings remain", async () => {
  const { loginProviders } = await import("../auth/config")
  const config = { AUTH_PASSWORD: "shared", GITHUB_ID: "id", GITHUB_SECRET: "secret" }
  expect(loginProviders(config)).toEqual([])
  expect(loginProviders({ ...config, AUTH_SINGLE_USER: "0" })).toEqual(["github"])
})

it("removes off-policy keys before automatic planner and query rewrite selection", async () => {
  const { restrictModelKeys } = await import("../llm/model-router")
  const keys = { openai: "a", deepseek: "b", tavily: "c" }
  expect(restrictModelKeys(keys, ["openai"])).toEqual({ openai: "a", tavily: "c" })
  expect(restrictModelKeys(keys, [])).toEqual(keys)
  expect(restrictModelKeys(keys, ["deepseek_openai_compat"])).toEqual({ deepseek: "b", tavily: "c" })
})

it("links only grounded project citations in prose to the active deployment's preview", async () => {
  const { linkProjectCitations } = await import("../tools/citation-verifier")
  const { synthesizeCitationsMarkdown } = await import("../tools/search-tool")
  vi.stubEnv("NEXT_PUBLIC_BASE_PATH", "/scholar")
  try {
    const url = "/scholar/api/documents/doc-1/preview?chunkId=chk-1"
    const hit = { source_id: "1", title: "Grounded", url, snippet: "evidence" }
    const text = "Evidence [1] [2] `[1]` [1](https://example.org)"
    expect(linkProjectCitations(text, [hit])).toBe("Evidence [[1]](" + url + ") [2] `[1]` [1](https://example.org)")
    expect(linkProjectCitations(text, [{ ...hit, url: "//untrusted.test" }])).toBe(text)
    expect(synthesizeCitationsMarkdown([hit]).markdown).toContain("[Grounded](" + url + ")")
  } finally { vi.unstubAllEnvs() }
})
