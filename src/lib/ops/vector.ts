// A guard for conventional generated migration statements, not a general SQL parser.
// The live catalog check after deploy also catches renamed, partial or invalid indexes.
export function explicitlyDropsVectorIndex(sql: string) {
  return /\bDROP\s+INDEX\b[^;]*\bDocumentChunk_embedding_idx\b/i.test(sql.replace(/--[^\n]*|\/\*[\s\S]*?\*\//g, " "))
}
