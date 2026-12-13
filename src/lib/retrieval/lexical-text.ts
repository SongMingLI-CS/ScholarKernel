/**
 * PDF extractors often put a separate text item around each Han glyph.
 * Normalize only lexical input, never stored evidence, offsets or V1 vectors.
 * Treat newlines as boundaries rather than joining adjacent paragraphs.
 */
export function lexicalText(text: string) {
  return text.normalize("NFKC").toLowerCase()
    .replace(/(?<=\p{Script=Han})[ \t]+(?=\p{Script=Han})/gu, "")
}

export function searchTerms(text: string) {
  const segments = lexicalText(text).match(/[\p{Script=Han}]+|[\p{L}\p{N}]+/gu) ?? []
  return segments.flatMap(segment => {
    if (!/\p{Script=Han}/u.test(segment)) return [Array.from(segment).slice(0, 120).join("")]
    const chars = Array.from(segment)
    return chars.length === 1 ? chars : chars.slice(1).map((char, i) => chars[i] + char)
  })
}
