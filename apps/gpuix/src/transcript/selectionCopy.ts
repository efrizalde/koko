import { inlineCodeSpans } from './inlineCodeSelection.ts'

/**
 * A selection that ends at a block boundary (a triple-clicked paragraph) can carry the start of
 * the following block from the native selection text: its heading marker, callout marker, or an
 * empty details opener, with none of that block's own text. Strip trailing lines that hold only
 * such a marker, keyed on the selected content rather than the block kind, so a selection that
 * genuinely spans blocks keeps every covered block and a whole-message copy is untouched.
 */
const MARKER_ONLY = /^(?:#{1,6}|>{1,3}(?:\s*\[![^\]]*\])?|(?:<\/?(?:details|summary)>)+|(?:-{3,}|\*{3,}|_{3,})|(?:[-*+]|\d+[.)]))\s*$/

export function cleanSelectionCopy(text: string): string {
  const lines = text.split('\n')
  let end = lines.length
  // Drop trailing blank lines first, then any marker-only lines they separated from the text.
  while (end > 0 && lines[end - 1]!.trim() === '') end--
  let stripped = false
  while (end > 1 && MARKER_ONLY.test(lines[end - 1]!.trim())) {
    end--
    stripped = true
    while (end > 0 && lines[end - 1]!.trim() === '') end--
  }
  if (!stripped) return text
  return lines.slice(0, end).join('\n')
}

/**
 * The cleaned text when a native selection carries a following block's marker, else null:
 * callers that would otherwise let the native copy run (a Markdown preview selection, which
 * records no quote selection) copy this instead and consume the chord only then, so an
 * ordinary selection keeps the native copy and its flavors untouched.
 */
export function cleanedBoundaryCopy(text: string | null): string | null {
  if (!text) return null
  const cleaned = cleanSelectionCopy(text)
  return cleaned !== text && cleaned.trim() ? cleaned : null
}

/**
 * Copying a selection that lies inside a quote or callout (#717): the native
 * selection text drops the quote markers (a list inside a callout pastes as a
 * bare list, and a nested list loses them even when the top level keeps
 * them), so the pasted text reads as the reader's own words. When every
 * selected line matches a run of quoted lines in the message source, copy
 * those source lines instead, markers, nesting, and callout label included.
 * Anything else returns null and the selection copies as today: a selection
 * spanning outside the quote, one that matches several places with different
 * results, and a whole-message copy never gain doubled markers.
 */
const QUOTED_LINE = /^(\s{0,3}(?:>\s?)+)(.*)$/
const CALLOUT_LABEL = /^\s{0,3}>\s*\[![^\]]+\]/
const LIST_MARKER = /^\s*(?:[-*+•]|\d+[.)])\s+(?:\[[ xX]\]\s+)?/

/** A line's words for matching: quote and list markers off, spacing folded. */
function matchText(line: string): string {
  return line.replace(/^\s*(?:>\s?)+/, '').replace(LIST_MARKER, '').trim().replace(/\s+/g, ' ')
}

export function quotedSelectionCopy(selection: string, source: string): string | null {
  const picked = selection.split('\n')
  while (picked.length && !picked[picked.length - 1]!.trim()) picked.pop()
  while (picked.length && !picked[0]!.trim()) picked.shift()
  if (!picked.length || !picked.some((line) => line.trim())) return null
  const lines = source.split('\n')
  const outputs = new Set<string>()
  for (let start = 0; start + picked.length <= lines.length; start++) {
    const out: string[] = []
    let matched = true
    for (let offset = 0; offset < picked.length; offset++) {
      const quoted = QUOTED_LINE.exec(lines[start + offset]!)
      if (!quoted) { matched = false; break }
      const want = matchText(picked[offset]!)
      const have = matchText(lines[start + offset]!)
      if (!want) {
        if (have) { matched = false; break }
        out.push(quoted[1]!.trimEnd())
      } else if (want === have) {
        out.push(lines[start + offset]!)
      } else if ((offset === 0 || offset === picked.length - 1) && have.includes(want)) {
        // A selection that starts or ends mid-line copies only its own words, marked.
        out.push(`${quoted[1]}${picked[offset]!.replace(/^\s*(?:>\s?)+/, '').trim()}`)
      } else { matched = false; break }
    }
    if (!matched) continue
    // A callout's label names the block the selection came from, so it rides
    // along even when the selection starts below it.
    let blockStart = start
    while (blockStart > 0 && QUOTED_LINE.test(lines[blockStart - 1]!)) blockStart--
    if (blockStart < start && CALLOUT_LABEL.test(lines[blockStart]!)) out.unshift(lines[blockStart]!)
    outputs.add(out.join('\n'))
  }
  if (outputs.size !== 1) return null
  const [only] = outputs
  return only === selection ? null : only!
}

/**
 * The language of the code a selection lies wholly inside, so "Save to note"
 * can mark the excerpt as code (#312): a fenced block names its language,
 * and an indented block or an inline snippet is code with no language
 * named. An empty string means code with no language named; null means not
 * plainly code: prose, a selection spanning out of the code, the same lines
 * in blocks of two languages, or the same inline text in more than one
 * place. The first and last picked lines may start or end mid-line.
 */
export function codeSelectionLanguage(selection: string, source: string): string | null {
  const picked = selection.split('\n')
  while (picked.length && !picked[picked.length - 1]!.trim()) picked.pop()
  while (picked.length && !picked[0]!.trim()) picked.shift()
  if (!picked.length || !picked.some((line) => line.trim())) return null
  // One short line matches too much by accident to call it code.
  if (picked.length === 1 && picked[0]!.trim().length < 4) return null
  if (picked.some((line) => /^ {0,3}(`{3,}|~{3,})/.test(line))) return null
  const blocks: { language: string; lines: string[] }[] = []
  let open: { marker: string; language: string; lines: string[] } | null = null
  // An indented block, dedented so its lines match the rendered selection.
  // It only starts after a blank line, never interrupting a paragraph, and
  // never under a list item or quote, where the indent is their content.
  let indented: string[] | null = null
  let afterBlank = true
  let prevListOrQuote = false
  const closeIndented = () => {
    if (!indented) return
    while (indented.length && !indented[indented.length - 1]!.trim()) indented.pop()
    if (indented.length) blocks.push({ language: '', lines: indented })
    indented = null
  }
  for (const rawLine of source.split('\n')) {
    const line = rawLine.endsWith('\r') ? rawLine.slice(0, -1) : rawLine
    const marker = /^ {0,3}(`{3,}|~{3,})(.*)$/.exec(line)
    if (open) {
      if (marker && marker[1]![0] === open.marker[0] && marker[1]!.length >= open.marker.length && !marker[2]!.trim()) {
        blocks.push({ language: open.language, lines: open.lines })
        open = null
        afterBlank = false
      } else open.lines.push(line)
      continue
    }
    if (marker && !(marker[1]![0] === '`' && marker[2]!.includes('`'))) {
      closeIndented()
      const word = marker[2]!.trim().split(/\s+/)[0] ?? ''
      open = { marker: marker[1]!, language: /^[\w#+.-]+$/.test(word) ? word : '', lines: [] }
      afterBlank = false
      continue
    }
    const indent = /^(?: {4}|\t)(.*)$/.exec(line)
    if (indent && (indented || (afterBlank && !prevListOrQuote))) {
      indented ??= []
      indented.push(indent[1]!)
      afterBlank = false
      continue
    }
    if (!line.trim()) {
      // A blank line may sit inside an indented block; it ends it only
      // when what follows is not indented, which closeIndented trims.
      if (indented) indented.push('')
      afterBlank = true
      continue
    }
    closeIndented()
    afterBlank = false
    prevListOrQuote = /^\s{0,3}(?:>|[-*+]\s|\d+[.)]\s)/.test(line)
  }
  closeIndented()
  if (open) blocks.push({ language: open.language, lines: open.lines })
  const languages = new Set<string>()
  for (const block of blocks) {
    for (let start = 0; start + picked.length <= block.lines.length; start++) {
      let matched = true
      for (let offset = 0; offset < picked.length; offset++) {
        const want = picked[offset]!.trimEnd()
        const have = block.lines[start + offset]!.trimEnd()
        const edge = offset === 0 || offset === picked.length - 1
        if (want === have) continue
        if (edge && want.trim() && have.includes(want.trim())) continue
        matched = false
        break
      }
      if (matched) languages.add(block.language)
    }
  }
  if (languages.size) return languages.size === 1 ? [...languages][0]! : null
  // Inline code: a one-line selection inside a snippet is code with no
  // language named, but only when the picked text occurs once in the whole
  // message, so the same words in prose or a second snippet stay plain.
  if (picked.length !== 1) return null
  const needle = picked[0]!.trim()
  if (!inlineCodeSpans(source).some((span) => span.includes(needle))) return null
  const at = source.indexOf(needle)
  return at >= 0 && source.indexOf(needle, at + 1) < 0 ? '' : null
}
