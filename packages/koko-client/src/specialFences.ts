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
    // One pass, so an escaped entity stays text: `&amp;quot;` reads `&quot;`, not a quote.
    .replace(/&(?:amp|quot|#39|lt|gt);/gi, (entity) =>
      ({ '&amp;': '&', '&quot;': '"', '&#39;': "'", '&lt;': '<', '&gt;': '>' })[entity.toLowerCase()] ?? entity)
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

interface DetailsState {
  depth: number
  fence?: string
}

// Ignore literal closing tags in fenced examples. Both the full parser and
// the streaming parser track the same nesting rules across line breaks.
function detailsLine(state: DetailsState, line: string, tagName: string) {
  const fm = FENCE_RE.exec(line)
  if (state.fence) {
    if (fm && fm[1]![0] === state.fence[0] && fm[1]!.length >= state.fence.length && !fm[2]!.trim()) state.fence = undefined
    return
  }
  if (fm && !(fm[1]![0] === '`' && fm[2]!.includes('`'))) {
    state.fence = fm[1]!
    return
  }
  if (!line.includes('<')) return
  for (const tag of line.matchAll(new RegExp(`<\\/?${tagName}\\b[^>]*>`, 'gi'))) {
    if (tag[0].startsWith('</')) {
      state.depth--
      if (state.depth === 0) return { tagStart: tag.index!, inlineEnd: tag.index! + tag[0].length }
    } else {
      state.depth++
    }
  }
}

function findDetailsClose(lines: readonly string[], start: number, tagName = 'details') {
  const state: DetailsState = { depth: 0 }
  for (let i = start; i < lines.length; i++) {
    const close = detailsLine(state, lines[i]!, tagName)
    if (close) return { closeLine: i, ...close }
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

interface StreamingState {
  fence?: { marker: string; special: boolean }
  details?: DetailsState
  math?: string
  end: number
}

/** Consume one complete line, or preview the still-growing last line on a copy. */
function advance(state: StreamingState, line: string, end: number) {
  if (state.details) {
    if (detailsLine(state.details, line, 'details')) {
      state.details = undefined
      state.end = end
    }
    return
  }
  if (state.math) {
    if (line.includes(state.math)) {
      state.math = undefined
      state.end = end
    }
    return
  }
  const fm = FENCE_RE.exec(line)
  if (state.fence) {
    const { marker, special } = state.fence
    if (fm && fm[1]![0] === marker[0] && fm[1]!.length >= marker.length && !fm[2]!.trim()) {
      if (special) state.end = end
      state.fence = undefined
    }
  } else if (fm && !(fm[1]![0] === '`' && fm[2]!.includes('`'))) {
    const lang = fm[2]!.trim().split(/\s+/)[0]?.toLowerCase() ?? ''
    state.fence = { marker: fm[1]!, special: STREAMING_SETTLED_LANGS.has(lang) || lang === 'suggestion' || lang.startsWith('suggestion:') }
  } else if (/^ {0,3}(?:\$\$|\\\[)/.test(line)) {
    const trimmed = line.trimStart()
    const delimiter = trimmed.startsWith('$$') ? '$$' : '\\]'
    const close = trimmed.indexOf(delimiter, 2)
    if (close > 2 && trimmed.slice(2, close).trim()) state.end = end
    else state.math = delimiter
  } else if (line.includes('<') && (DETAILS_OPEN_RE.test(line) || midLineHtmlOpen(line)?.tag === 'details')) {
    const details = { depth: 0 }
    if (detailsLine(details, line, 'details')) state.end = end
    else state.details = details
  }
}

/** Per streaming piece. Only newline-terminated lines are final. Edits and
 * switches to a different piece must discard the old parse state. */
export function createStreamingSplitter() {
  let previous = ''
  let offset = 0
  let state: StreamingState = { end: -1 }
  return (text: string): { settled: string; tail: string } | null => {
    if (!text.startsWith(previous)) {
      state = { end: -1 }
      offset = 0
    }
    previous = text
    let end = state.end
    while (offset < text.length) {
      const newline = text.indexOf('\n', offset)
      const stop = newline < 0 ? text.length : newline
      const line = stripCr(text.slice(offset, stop))
      if (newline < 0) {
        const preview = { ...state, details: state.details && { ...state.details } }
        advance(preview, line, stop)
        end = preview.end
        break
      }
      advance(state, line, stop)
      end = state.end
      offset = newline + 1
    }
    return end < 0 ? null : { settled: text.slice(0, end), tail: text.slice(end + 1) }
  }
}

/** Stateless version for a single snapshot. */
export function splitStreamingSettledTail(text: string): { settled: string; tail: string } | null {
  return createStreamingSplitter()(text)
}
