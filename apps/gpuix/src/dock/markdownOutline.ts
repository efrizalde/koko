// The Markdown preview outline: headings parsed once per document revision and the
// document split into one section per heading, so the outline can scroll to a
// section's own box instead of depending on rendered heading anchors.
//
// Headings are the ones a reader sees at the top level: ATX (`#` to `######`) and
// setext (`===` / `---` under a paragraph). Headings inside fenced code, block
// quotes, `<details>`, HTML comments, and indented code are not outline entries,
// because they do not render as document headings. This is a line scanner, not a
// full CommonMark parser; the cases it approximates are the ones where a heading
// is nested inside another block (a list item's continuation, raw HTML), which a
// top-level outline should not list anyway.

export interface OutlineHeading {
  /** Position among all headings, stable for one revision. */
  index: number
  level: number
  /** The heading's plain text, inline markup removed. */
  text: string
  /** First source line of the heading (the paragraph's first line for setext). */
  line: number
}

export interface MarkdownSection {
  /** The heading that opens the section, or null for the preamble. */
  heading: OutlineHeading | null
  text: string
}

const ATX = /^( {0,3})(#{1,6})(?:[ \t]+(.*?)|[ \t]*)$/
const SETEXT = /^ {0,3}(=+|-+)[ \t]*$/
const FENCE = /^ {0,3}(`{3,}|~{3,})(.*)$/
const BLOCKQUOTE = /^ {0,3}>/
const LIST_ITEM = /^ {0,3}(?:[-*+]|\d{1,9}[.)])[ \t]/
const THEMATIC_BREAK = /^ {0,3}(?:(?:-[ \t]*){3,}|(?:_[ \t]*){3,}|(?:\*[ \t]*){3,})$/
const DEFINITION = /^ {0,3}\[[^\]]+\]:/
const TABLE_DELIMITER = /^ {0,3}\|?[ \t:|-]*-[ \t:|-]*$/

/** Inline markup removed for an outline label: links keep their text, images their alt, code its contents. */
export function inlineHeadingText(raw: string): string {
  let text = raw
  text = text.replace(/!\[([^\]]*)\]\([^)]*\)/g, '$1')
  text = text.replace(/\[([^\]]*)\]\([^)]*\)/g, '$1')
  text = text.replace(/\[([^\]]*)\]\[[^\]]*\]/g, '$1')
  text = text.replace(/(`+)(.+?)\1/g, '$2')
  text = text.replace(/(\*\*|__)(.+?)\1/g, '$2')
  text = text.replace(/~~(.+?)~~/g, '$1')
  text = text.replace(/\*([^*]+)\*/g, '$1')
  text = text.replace(/\b_([^_]+)_\b/g, '$1')
  text = text.replace(/<[^>]+>/g, '')
  text = text.replace(/\\([\\`*{}\[\]()#+\-.!_>~|])/g, '$1')
  text = text.replace(/&(#\d+|#x[0-9a-fA-F]+|amp|lt|gt|quot|apos|nbsp);/g, (_whole, entity: string) => {
    if (entity.startsWith('#x')) return String.fromCodePoint(parseInt(entity.slice(2), 16))
    if (entity.startsWith('#')) return String.fromCodePoint(parseInt(entity.slice(1), 10))
    return { amp: '&', lt: '<', gt: '>', quot: '"', apos: "'", nbsp: ' ' }[entity] ?? ''
  })
  return text.replace(/\s+/g, ' ').trim()
}

/** Headings and the sections they open. The preamble section is always first, even when empty. */
export function splitMarkdownSections(body: string): { headings: OutlineHeading[]; sections: MarkdownSection[] } {
  const lines = body.split('\n').map((line) => (line.endsWith('\r') ? line.slice(0, -1) : line))
  const found: { level: number; text: string; line: number }[] = []
  let fence: { marker: string; length: number } | null = null
  let details = 0
  let comment = false
  // The current paragraph's first line, for a setext underline to claim; -1 when the
  // previous line cannot be setext heading text.
  let paragraph = -1
  let previousBlank = true

  for (let i = 0; i < lines.length; i++) {
    const line = lines[i]!
    if (fence) {
      const close = FENCE.exec(line)
      if (close && close[1]![0] === fence.marker && close[1]!.length >= fence.length && !close[2]!.trim()) fence = null
      paragraph = -1
      previousBlank = false
      continue
    }
    if (comment) {
      if (line.includes('-->')) comment = false
      paragraph = -1
      previousBlank = false
      continue
    }
    if (!line.trim()) {
      paragraph = -1
      previousBlank = true
      continue
    }
    const fenceStart = FENCE.exec(line)
    if (fenceStart && !(fenceStart[1]![0] === '`' && fenceStart[2]!.includes('`'))) {
      fence = { marker: fenceStart[1]![0]!, length: fenceStart[1]!.length }
      paragraph = -1
      previousBlank = false
      continue
    }
    const trimmed = line.trimStart()
    if (trimmed.startsWith('<!--')) {
      if (!trimmed.includes('-->', 4)) comment = true
      paragraph = -1
      previousBlank = false
      continue
    }
    if (/^<details(?=[\s>])/i.test(trimmed)) details++
    else if (/^<\/details\s*>/i.test(trimmed)) details = Math.max(0, details - 1)
    if (details > 0 || BLOCKQUOTE.test(line)) {
      paragraph = -1
      previousBlank = false
      continue
    }
    const setext = SETEXT.exec(line)
    if (setext && paragraph >= 0) {
      found.push({
        level: setext[1]![0] === '=' ? 1 : 2,
        text: inlineHeadingText(lines.slice(paragraph, i).join(' ')),
        line: paragraph,
      })
      paragraph = -1
      previousBlank = false
      continue
    }
    const atx = ATX.exec(line)
    // An indented ATX line after other text is a nested block's heading (a list
    // item's continuation), not a document heading; at column 0 it ends the block.
    if (atx && (atx[1]!.length === 0 || previousBlank)) {
      const raw = (atx[3] ?? '').replace(/[ \t]+#+[ \t]*$/, '').replace(/^#+$/, '')
      found.push({ level: atx[2]!.length, text: inlineHeadingText(raw), line: i })
      paragraph = -1
      previousBlank = false
      continue
    }
    if (LIST_ITEM.test(line) || THEMATIC_BREAK.test(line) || DEFINITION.test(line) ||
      (line.includes('|') && TABLE_DELIMITER.test(line)) || /^ {4}|\t/.test(line) || trimmed.startsWith('<')) {
      paragraph = -1
    } else if (paragraph < 0) {
      paragraph = i
    }
    previousBlank = false
  }

  const headings = found.map((heading, index) => ({ ...heading, index }))
  const sections: MarkdownSection[] = []
  let start = 0
  for (const heading of headings) {
    sections.push({
      heading: sections.length === 0 ? null : headings[sections.length - 1]!,
      text: lines.slice(start, heading.line).join('\n'),
    })
    start = heading.line
  }
  sections.push({
    heading: headings.length ? headings[headings.length - 1]! : null,
    text: lines.slice(start).join('\n'),
  })
  return { headings, sections }
}

/** Whether the next heading is deeper, so this one can collapse its subtree. */
export function headingHasChildren(headings: OutlineHeading[], index: number): boolean {
  const next = headings[index + 1]
  return !!next && next.level > headings[index]!.level
}

/** Headings the outline shows: at most `depth` deep, with collapsed subtrees folded away. */
export function visibleHeadings(headings: OutlineHeading[], depth: number, collapsed: ReadonlySet<number>): OutlineHeading[] {
  const visible: OutlineHeading[] = []
  let foldedAt = Infinity
  for (const heading of headings) {
    if (heading.level <= foldedAt) foldedAt = Infinity
    if (foldedAt !== Infinity) continue
    if (heading.level > depth) continue
    visible.push(heading)
    if (collapsed.has(heading.index)) foldedAt = heading.level
  }
  return visible
}

/** Every heading with a subtree, for collapse-all. */
export function collapsibleHeadings(headings: OutlineHeading[]): number[] {
  return headings.filter((heading) => headingHasChildren(headings, heading.index)).map((heading) => heading.index)
}

/**
 * The heading being read: the last one whose section top (`tops`, aligned with
 * `headings`, in content coordinates) sits at or above the reading line.
 * -1 while the preamble is being read.
 */
export function activeHeadingIndex(tops: readonly (number | undefined)[], readingLine: number): number {
  let active = -1
  for (let i = 0; i < tops.length; i++) {
    const top = tops[i]
    if (top !== undefined && top <= readingLine) active = i
  }
  return active
}

/** Footnote labels defined in a text, outside fenced code. Sections use this to
 *  tell citations whose definition lives in another section from local ones. */
export function footnoteDefinitionLabels(text: string): Set<string> {
  const labels = new Set<string>()
  let fence: { marker: string; length: number } | null = null
  for (const raw of text.split('\n')) {
    const line = raw.endsWith('\r') ? raw.slice(0, -1) : raw
    const fenceLine = FENCE.exec(line)
    if (fence) {
      if (fenceLine && fenceLine[1]![0] === fence.marker && fenceLine[1]!.length >= fence.length && !fenceLine[2]!.trim()) fence = null
      continue
    }
    if (fenceLine && !(fenceLine[1]![0] === '`' && fenceLine[2]!.includes('`'))) {
      fence = { marker: fenceLine[1]![0]!, length: fenceLine[1]!.length }
      continue
    }
    const definition = /^ {0,3}(?:> ?)*\[\^([^\]\s]+)\]:/.exec(line)
    if (definition) labels.add(definition[1]!)
  }
  return labels
}
