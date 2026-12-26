import { splitDiffFences, type FenceSegment } from './diffFence.ts'

export type SpecialMarkdownBlock =
  | FenceSegment
  | { kind: 'mermaid'; code: string }
  | { kind: 'svg'; code: string }
  | { kind: 'suggestion'; code: string; range?: string }
  | { kind: 'details'; summary: string; body: string; open: boolean }

const FENCE_RE = /^ {0,3}(`{3,}|~{3,})(.*)$/
const DETAILS_OPEN_RE = /^ {0,3}<details(?:\s([^>]*))?>/i
const DETAILS_CLOSE_RE = /<\/details\s*>/i
const SUMMARY_BLOCK_RE = /<summary\b[^>]*>([\s\S]*?)<\/summary\s*>/i

const stripCr = (line: string) => (line.endsWith('\r') ? line.slice(0, -1) : line)

/** True when a fence info string selects Mermaid (`mermaid`, case-insensitive). */
export function isMermaidLanguage(language?: string): boolean {
  return (language ?? '').trim().split(/\s+/)[0]!.toLowerCase() === 'mermaid'
}

/** Parses `suggestion` or `suggestion:-1+2` (case-insensitive); returns `{ range }` or null when not a suggestion fence. */
export function parseSuggestionTag(language?: string): { range?: string } | null {
  const first = (language ?? '').trim().split(/\s+/)[0] ?? ''
  const lower = first.toLowerCase()
  if (lower === 'suggestion') return {}
  if (lower.startsWith('suggestion:')) {
    const range = first.slice('suggestion:'.length).trim()
    return range ? { range } : {}
  }
  return null
}

export function isSuggestionLanguage(language?: string): boolean {
  return parseSuggestionTag(language) !== null
}

function classifyClosedFence(lang: string): 'mermaid' | 'svg' | 'suggestion' | 'diff' | null {
  const tag = lang.trim().split(/\s+/)[0]?.toLowerCase() ?? ''
  if (tag === 'mermaid') return 'mermaid'
  if (tag === 'svg') return 'svg'
  if (tag === 'suggestion' || tag.startsWith('suggestion:')) return 'suggestion'
  if (tag === 'diff' || tag === 'patch') return 'diff'
  return null
}

function cleanSummary(raw: string): string {
  const plain = raw
    .replace(/<[^>]+>/g, ' ')
    .replace(/&lt;/gi, '<')
    .replace(/&gt;/gi, '>')
    .replace(/&amp;/gi, '&')
    .replace(/&quot;/gi, '"')
    .replace(/&#39;/gi, "'")
    .replace(/\s+/g, ' ')
    .trim()
  return plain || 'Details'
}

function trimBlankEdgeLines(text: string): string {
  const lines = text.split('\n')
  let start = 0
  while (start < lines.length && !lines[start]!.trim()) start++
  let end = lines.length
  while (end > start && !lines[end - 1]!.trim()) end--
  return lines.slice(start, end).join('\n')
}

function parseDetailsInner(rawInner: string): { summary: string; body: string } {
  const match = SUMMARY_BLOCK_RE.exec(rawInner)
  if (!match) return { summary: 'Details', body: trimBlankEdgeLines(rawInner) }
  const summary = cleanSummary(match[1]!)
  const before = rawInner.slice(0, match.index)
  const after = rawInner.slice(match.index + match[0].length)
  return { summary, body: trimBlankEdgeLines(`${before}\n${after}`) }
}

/**
 * Finds the end index (exclusive, in `lines`) of a closed `<details>...</details>` block starting at line `start`,
 * skipping nested fenced code blocks so literal `</details>` inside code examples does not terminate early.
 */
function findDetailsClose(lines: readonly string[], start: number, tagName = 'details'): { closeLine: number; tagStart: number; inlineEnd: number } | null {
  let depth = 0
  let fence: { char: string; len: number } | null = null
  for (let i = start; i < lines.length; i++) {
    const line = lines[i]!
    const fm = FENCE_RE.exec(line)
    if (fence) {
      if (fm && fm[1]![0] === fence.char && fm[1]!.length >= fence.len && !fm[2]!.trim()) fence = null
      continue
    }
    if (fm && !(fm[1]![0] === '`' && fm[2]!.includes('`'))) {
      fence = { char: fm[1]![0]!, len: fm[1]!.length }
      continue
    }
    // Scan `<details` and `</details>` occurrences in left-to-right order on this line.
    const tags = line.matchAll(new RegExp(`<\\/?${tagName}\\b[^>]*>`, 'gi'))
    for (const tag of tags) {
      if (tag[0].startsWith('</')) {
        depth--
        if (depth === 0) return { closeLine: i, tagStart: tag.index!, inlineEnd: tag.index! + tag[0].length }
      } else {
        depth++
      }
    }
  }
  return null
}


const MID_LINE_HTML_RE = /<(details|div)\b[^>]*>/i

/** A `<details>`/`<div>` opened mid-line (prose before it), outside a code span, or null. */
function midLineHtmlOpen(line: string): { tag: 'details' | 'div'; index: number; tagText: string } | null {
  const match = MID_LINE_HTML_RE.exec(line)
  if (!match || match.index === 0 || !line.slice(0, match.index).trim()) return null
  if (line[match.index - 1] === '\\') return null
  // An odd run of backticks before the tag means it sits inside a code span.
  const ticks = line.slice(0, match.index).replace(/\\`/g, '').match(/`+/g)
  if (ticks && ticks.reduce((sum, run) => sum + run.length, 0) % 2 === 1) return null
  return { tag: match[1]!.toLowerCase() as 'details' | 'div', index: match.index, tagText: match[0] }
}

/** The line with details/div/summary tags removed, so enclosed text stays visible while a block streams. */
function stripHtmlBlockTags(line: string): string {
  return line.replace(/<\/summary\s*>/gi, ': ').replace(/<\/?(?:details|div|summary)\b[^>]*>/gi, '')
}

/**
 * Splits a Markdown string into prose segments, closed special fences (`diff`/`patch`, `mermaid`, `svg`,
 * `suggestion`), and closed top-level `<details>...</details>` disclosures. Unclosed blocks stay prose so
 * streaming text renders safely until closed. Returns `null` when nothing special was lifted.
 */
export function splitSpecialBlocks(source: string): SpecialMarkdownBlock[] | null {
  const hasFence = source.includes('```') || source.includes('~~~')
  const hasDetails = /<details\b/i.test(source)
  const hasDiv = /<div\b/i.test(source)
  if (!hasFence && !hasDetails && !hasDiv) return null

  const rawLines = source.split('\n')
  const lines = rawLines.map(stripCr)
  const out: SpecialMarkdownBlock[] = []
  let prose: string[] = []
  let lifted = false
  let afterBlank = true
  let indentedCode = false
  let strippingHtmlTags = false

  const flush = () => {
    const text = prose.join('\n')
    if (text) out.push({ kind: 'markdown', text })
    prose = []
  }

  for (let i = 0; i < lines.length; i++) {
    const line = lines[i]!
    const rawLine = rawLines[i]!

    if (!line.trim()) {
      prose.push(rawLine)
      afterBlank = true
      indentedCode = false
      continue
    }

    if (/^(?: {4}|\t)/.test(line) && (afterBlank || indentedCode)) {
      indentedCode = true
      afterBlank = false
      prose.push(rawLine)
      continue
    }
    indentedCode = false
    afterBlank = false

    const fm = FENCE_RE.exec(line)
    if (fm && !(fm[1]![0] === '`' && fm[2]!.includes('`'))) {
      const marker = fm[1]!
      const lang = fm[2]!.trim()
      let close = i + 1
      while (close < lines.length) {
        const end = FENCE_RE.exec(lines[close]!)
        if (end && end[1]![0] === marker[0] && end[1]!.length >= marker.length && !end[2]!.trim()) break
        close++
      }
      const kind = close < lines.length ? classifyClosedFence(lang) : null
      if (!kind) {
        prose.push(...rawLines.slice(i, Math.min(close + 1, rawLines.length)))
        i = close
        continue
      }
      flush()
      lifted = true
      if (kind === 'diff') {
        const rawSlice = rawLines.slice(i, close + 1).join('\n')
        const parsed = splitDiffFences(rawSlice).find(s => s.kind === 'diff')
        if (parsed && parsed.kind === 'diff') out.push(parsed)
        else out.push({ kind: 'markdown', text: rawSlice })
      } else {
        const body = lines.slice(i + 1, close).join('\n')
        if (kind === 'mermaid') out.push({ kind: 'mermaid', code: body })
        else if (kind === 'svg') out.push({ kind: 'svg', code: body })
        else {
          const sug = parseSuggestionTag(lang)
          out.push({ kind: 'suggestion', code: body, ...(sug?.range ? { range: sug.range } : {}) })
        }
      }
      i = close
      continue
    }

    // A `<details>`/`<div>` opened mid-line: the native HTML handling can hide the enclosed
    // text, so a closed details lifts like a line-start one, a closed div unwraps to its
    // inner Markdown, and an unclosed one (still streaming) drops its tags so the text
    // already arrived stays visible until the close lands.
    const mid = midLineHtmlOpen(line)
    if (mid) {
      const closed = findDetailsClose(lines, i, mid.tag)
      const before = line.slice(0, mid.index)
      if (!closed) {
        lifted = true
        strippingHtmlTags = true
        prose.push(stripHtmlBlockTags(rawLine))
        afterBlank = false
        continue
      }
      lifted = true
      const startOffset = mid.index + mid.tagText.length
      let rawInner: string
      if (closed.closeLine === i) {
        rawInner = line.slice(startOffset, closed.tagStart)
      } else {
        const closeLineText = lines[closed.closeLine]!
        const middle = lines.slice(i + 1, closed.closeLine)
        const lastHead = closed.tagStart > 0 ? closeLineText.slice(0, closed.tagStart) : ''
        rawInner = [line.slice(startOffset), ...middle, lastHead].join('\n')
      }
      const tail = lines[closed.closeLine]!.slice(closed.inlineEnd)
      if (mid.tag === 'details') {
        if (before.trim()) prose.push(before.trimEnd())
        flush()
        const attrs = mid.tagText.slice('<details'.length, -1)
        const isOpen = /\bopen(?:\s*=\s*(?:"[^"]*"|'[^']*'|[^\s>]+))?\b/i.test(attrs)
        const { summary, body } = parseDetailsInner(rawInner)
        out.push({ kind: 'details', summary, body, open: isOpen })
        if (tail.trim()) prose.push(tail.trim())
      } else {
        prose.push(`${before}${rawInner}${tail}`)
      }
      i = closed.closeLine
      continue
    }
    if (strippingHtmlTags && /<\/?(?:details|div|summary)\b/i.test(line)) {
      prose.push(stripHtmlBlockTags(rawLine))
      continue
    }

    const dm = DETAILS_OPEN_RE.exec(line)
    if (dm) {
      const closed = findDetailsClose(lines, i)
      if (closed) {
        flush()
        lifted = true
        const attrs = dm[1] ?? ''
        const isOpen = /\bopen(?:\s*=\s*(?:"[^"]*"|'[^']*'|[^\s>]+))?\b/i.test(attrs)
        const startOffset = dm[0].length
        let rawInner: string
        if (closed.closeLine === i) {
          rawInner = line.slice(startOffset, closed.tagStart)
        } else {
          const closeLineText = lines[closed.closeLine]!
          const middle = lines.slice(i + 1, closed.closeLine)
          const firstRest = line.slice(startOffset)
          const lastHead = closed.tagStart > 0 ? closeLineText.slice(0, closed.tagStart) : ''
          rawInner = [firstRest, ...middle, lastHead].join('\n')
        }
        const { summary, body } = parseDetailsInner(rawInner)
        out.push({ kind: 'details', summary, body, open: isOpen })
        const tail = lines[closed.closeLine]!.slice(closed.inlineEnd).trim()
        if (tail) prose.push(tail)
        i = closed.closeLine
        continue
      }
    }

    prose.push(rawLine)
  }

  if (!lifted) return null
  flush()
  return out
}

const STREAMING_SETTLED_LANGS = new Set(['mermaid', 'svg', 'math', 'latex', 'tex', 'katex', 'diff', 'patch'])

/**
 * Splits a live streaming tail piece after the last ALREADY-CLOSED special block (`mermaid`, `svg`, `math`,
 * `latex`, `tex`, `katex`, `diff`, `patch`, `suggestion`, closed `$$...$$` / `\[...\]`, or `<details>...</details>`)
 * so finished diagrams and formulas render immediately while the trailing text keeps streaming.
 * Returns `null` when no settled special block exists yet.
 */
export function splitStreamingSettledTail(text: string): { settled: string; tail: string } | null {
  const mayHaveFence = text.includes('```') || text.includes('~~~')
  const mayHaveMath = text.includes('$$') || text.includes('\\[')
  const mayHaveDetails = /<details\b/i.test(text)
  if (!mayHaveFence && !mayHaveMath && !mayHaveDetails) return null

  // A streaming code block can contain thousands of ordinary lines. Only
  // fence candidates can change its state. Keep their original end offsets
  // so the split preserves CRLF and skips exactly one separating newline.
  const clean: string[] = []
  const ends: number[] = []
  if (!mayHaveMath && !mayHaveDetails) {
    const candidates = /(?:^|\n) {0,3}(?:`{3}|~{3})[^\n]*/g
    for (let match; (match = candidates.exec(text));) {
      const line = match[0]
      clean.push(stripCr(line.startsWith('\n') ? line.slice(1) : line))
      ends.push(candidates.lastIndex)
    }
  } else {
    let start = 0
    for (const line of text.split('\n')) {
      clean.push(stripCr(line))
      ends.push(start + line.length)
      start += line.length + 1
    }
  }
  let lastSettledEnd = -1

  for (let i = 0; i < clean.length; i++) {
    const line = clean[i]!
    const fm = FENCE_RE.exec(line)
    if (fm && !(fm[1]![0] === '`' && fm[2]!.includes('`'))) {
      const marker = fm[1]!
      const lang = fm[2]!.trim().split(/\s+/)[0]?.toLowerCase() ?? ''
      let close = i + 1
      while (close < clean.length) {
        const end = FENCE_RE.exec(clean[close]!)
        if (end && end[1]![0] === marker[0] && end[1]!.length >= marker.length && !end[2]!.trim()) break
        close++
      }
      if (close < clean.length) {
        if (STREAMING_SETTLED_LANGS.has(lang) || lang === 'suggestion' || lang.startsWith('suggestion:')) {
          lastSettledEnd = close + 1
        }
        i = close
        continue
      }
      // Unclosed fence reaches EOF: everything from here on must keep streaming raw.
      break
    }

    if (/^ {0,3}(?:\$\$|\\\[)/.test(line)) {
      const isDollar = line.trimStart().startsWith('$$')
      const closeDelim = isDollar ? '$$' : '\\]'
      const openLen = 2
      const trimmedStart = line.trimStart()
      const sameIdx = trimmedStart.indexOf(closeDelim, openLen)
      if (sameIdx > openLen && trimmedStart.slice(openLen, sameIdx).trim()) {
        lastSettledEnd = i + 1
        continue
      }
      let close = i + 1
      while (close < clean.length) {
        if (clean[close]!.includes(closeDelim)) break
        close++
      }
      if (close < clean.length) {
        lastSettledEnd = close + 1
        i = close
        continue
      }
      break
    }

    if (DETAILS_OPEN_RE.test(line) || midLineHtmlOpen(line)?.tag === 'details') {
      const closed = findDetailsClose(clean, i)
      if (closed) {
        lastSettledEnd = closed.closeLine + 1
        i = closed.closeLine
        continue
      }
      break
    }
  }

  if (lastSettledEnd <= 0) return null
  const end = ends[lastSettledEnd - 1]!
  return { settled: text.slice(0, end), tail: text.slice(end + 1) }
}
