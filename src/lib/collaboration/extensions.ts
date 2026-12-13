import { Mark } from "@tiptap/core"
import StarterKit from "@tiptap/starter-kit"
import { Table, TableCell, TableHeader, TableRow } from "@tiptap/extension-table"

const comment = Mark.create({
  name: "comment",
  inclusive: false,
  addAttributes: () => ({ note: { default: "", parseHTML: el => el.getAttribute("title") } }),
  parseHTML: () => [{ tag: "mark[title]" }],
  renderHTML: ({ mark }) => ["mark", { title: String(mark.attrs.note).slice(0, 1000) }, 0],
})

export function sharedExtensions() {
  return [StarterKit.configure({ undoRedo: false }), Table, TableCell, TableRow, TableHeader, comment]
}
