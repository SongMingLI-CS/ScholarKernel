import type { LibraryHit } from "./hybrid-search"

type Evidence = Pick<LibraryHit, "title" | "source_id" | "snippet" | "page" | "sectionTitle">

function cell(text: string) {
  return text.replace(/\s+/g, " ").trim().replaceAll("\\", "\\\\").replaceAll("|", "\\|")
    .replaceAll("<", "&lt;").replaceAll(">", "&gt;")
}

/** Retain the paper's own words so a user can check methods against the original passage. */
export function comparisonTable(hits: Evidence[]) {
  return [
    "| 编号 | 文献 | 章节 | 页码 | 方法与证据摘录 |",
    "| --- | --- | --- | --- | --- |",
    ...hits.map(hit => [
      "| [" + hit.source_id + "]", cell(hit.title), cell(hit.sectionTitle ?? ""), hit.page ?? "", cell(hit.snippet) + " |",
    ].join(" | ")),
  ].join("\n")
}
