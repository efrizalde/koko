// Markdown dialects agents write that plain GFM leaves as punctuation:
// GitHub-style alerts (`> [!WARNING]`), wiki links (`[[Target]]`), and
// tables whose delimiter row is malformed. All three are absorbed here as
// source transforms the transcript applies before rendering. Nothing applies
// inside code fences or inline code, and a table delimiter that may still be
// streaming in (the last line) is left alone so a half-arrived table does
// not flicker between shapes.

export type AlertKind = 'note' | 'tip' | 'important' | 'warning' | 'caution'
export const ALERT_LABELS: Record<AlertKind, string> = {
  note: 'Note',
  tip: 'Tip',
  important: 'Important',
  warning: 'Warning',
  caution: 'Caution',
}

export type MdSegment = { kind: 'text'; text: string } | { kind: 'alert'; alert: AlertKind; body: string }

const FENCE = /^ {0,3}(`{3,}|~{3,})(.*)$/

/**
 * The fence in force after `line`, or null when the line is prose. A closing
 * fence carries no info string, so a ```ts line inside a fence is code, not
 * its close; a backtick fence whose info string holds a backtick is prose,
 * not an opening fence. The same rule tableCopy and fileRefs apply.
 */
function fenceAfter(line: string, fence: string): { fence: string } | null {
  const marker = FENCE.exec(line)
  if (fence) {
    const closes = marker && marker[1]![0] === fence[0] && marker[1]!.length >= fence.length && !marker[2]!.trim()
    return { fence: closes ? '' : fence }
  }
  if (!marker || (marker[1]![0] === '`' && marker[2]!.includes('`'))) return null
  return { fence: marker[1]! }
}

const ALERT_START = /^ {0,3}>\s*\[!(NOTE|TIP|IMPORTANT|WARNING|CAUTION)\][ \t]*(.*)$/i
const QUOTE_LINE = /^ {0,3}>[ \t]?(.*)$/

/** Split GitHub-style alert blockquotes out of Markdown text, fence-aware. The alert body keeps its Markdown. */
export function splitAlerts(text: string): MdSegment[] {
  if (!text.includes('[!')) return [{ kind: 'text', text }]
  const out: MdSegment[] = []
  let lines: string[] = []
  let fence = ''
  const flush = () => { const joined = lines.join('\n'); if (joined.trim()) out.push({ kind: 'text', text: joined }); lines = [] }
  const source = text.split('\n')
  for (let i = 0; i < source.length; i++) {
    const line = source[i]!
    const boundary = fenceAfter(line, fence)
    if (boundary) { fence = boundary.fence; lines.push(line); continue }
    const start = ALERT_START.exec(line)
    if (!start) { lines.push(line); continue }
    flush()
    const body: string[] = []
    if (start[2]!.trim()) body.push(start[2]!)
    while (i + 1 < source.length) {
      const next = QUOTE_LINE.exec(source[i + 1]!)
      if (!next) break
      i++
      body.push(next[1]!)
    }
    out.push({ kind: 'alert', alert: start[1]!.toLowerCase() as AlertKind, body: body.join('\n').trim() })
  }
  flush()
  return out.length ? out : [{ kind: 'text', text }]
}

const WIKI = /\[\[([^\]\n|]+)(?:\|([^\]\n]+))?\]\]/g

/** Wiki targets named in the text (outside fences and inline code), in order, deduplicated. */
export function wikiTargets(text: string): string[] {
  if (!text.includes('[[')) return []
  const found: string[] = []
  eachOutsideCode(text, (stretch) => {
    for (const match of stretch.matchAll(WIKI)) {
      const target = match[1]!.trim()
      if (target && !found.includes(target)) found.push(target)
    }
    return stretch
  })
  return found
}

/**
 * `[[Target]]` and `[[Target|label]]` become Markdown links when `resolve`
 * knows the target; unknown targets stay literal. Code spans and fences are
 * exempt.
 */
export function resolveWikiLinks(text: string, resolve: (target: string) => string | null, options?: { unknown?: 'literal' | 'plain' }): string {
  if (!text.includes('[[')) return text
  return eachOutsideCode(text, (stretch) => stretch.replace(WIKI, (whole, rawTarget: string, rawLabel?: string) => {
    const target = rawTarget.trim()
    const href = target ? resolve(target) : null
    if (!href) return options?.unknown === 'plain' ? (rawLabel?.trim() || target || whole) : whole
    const label = (rawLabel?.trim() || target).replace(/([\\[\]])/g, '\\$1')
    return `[${label}](<${href.replace(/%/g, '%25').replace(/[<>]/g, encodeURIComponent)}>)`
  }))
}

/** Apply `fn` to the stretches of text outside fenced blocks and inline code spans, line by line. */
function eachOutsideCode(text: string, fn: (stretch: string) => string): string {
  let fence = ''
  return text.split('\n').map((line) => {
    const boundary = fenceAfter(line, fence)
    if (boundary) { fence = boundary.fence; return line }
    return line.split(/(`+[^`]*`+)/).map((piece, i) => (i % 2 ? piece : fn(piece))).join('')
  }).join('\n')
}

const DELIMITER_CELL = /^:?-+:?$/
const DELIMITER_JUNK = /^[:\-—–=_\s]+$/

/** Split a table row into cells on unescaped pipes, dropping the empty ends a leading/trailing pipe makes. */
export function tableCells(line: string): string[] {
  const cells: string[] = []
  let cell = ''
  for (let i = 0; i < line.length; i++) {
    const ch = line[i]!
    if (ch === '\\' && line[i + 1] === '|') { cell += '|'; i++ }
    else if (ch === '|') { cells.push(cell); cell = '' }
    else cell += ch
  }
  cells.push(cell)
  if (cells.length > 1 && cells[0]!.trim() === '') cells.shift()
  if (cells.length > 1 && cells.at(-1)!.trim() === '') cells.pop()
  return cells.map((c) => c.trim())
}

/** One delimiter cell's alignment, repaired: junk dashes become `---`, colons keep their meaning. */
function repairCell(cell: string): string | null {
  const trimmed = cell.trim()
  if (DELIMITER_CELL.test(trimmed)) return trimmed
  if (!DELIMITER_JUNK.test(trimmed) || !/[-—–=]/.test(trimmed)) return null
  const left = trimmed.startsWith(':')
  const right = trimmed.endsWith(':') && trimmed.length > 1
  return `${left ? ':' : ''}---${right ? ':' : ''}`
}

/**
 * Repair tables whose delimiter row is malformed but recoverable: wrong cell
 * count (missing or extra delimiter cells) or junk dash characters. The
 * header's cell count wins; alignments carry over by position. A delimiter
 * that is already valid GFM, a header without pipes, and a delimiter still
 * arriving as the last line are all left untouched.
 */
export function repairTables(text: string): string {
  if (!text.includes('|')) return text
  const lines = text.split('\n')
  let fence = ''
  let changed = false
  for (let i = 0; i < lines.length - 1; i++) {
    const line = lines[i]!
    const boundary = fenceAfter(line, fence)
    if (boundary) { fence = boundary.fence; continue }
    const header = tableCells(line)
    if (header.length < 2 || !line.includes('|')) continue
    const delimiterLine = lines[i + 1]!
    // The last line may still be arriving mid-stream: repairing it now would flicker as the rest lands.
    if (i + 1 === lines.length - 1 && !text.endsWith('\n')) continue
    if (!delimiterLine.includes('-') && !/[—–=]/.test(delimiterLine)) continue
    const cells = tableCells(delimiterLine)
    if (!cells.length) continue
    const repaired = cells.map(repairCell)
    if (repaired.some((c) => c === null)) continue
    const valid = cells.every((c) => DELIMITER_CELL.test(c))
    if (valid && cells.length === header.length) continue
    const fixed = header.map((_, index) => repaired[index] ?? '---')
    lines[i + 1] = `| ${fixed.join(' | ')} |`
    changed = true
    i++
  }
  return changed ? lines.join('\n') : text
}

/** The lookup key for a wiki target: trimmed, single-spaced, lowercased. */
export const wikiKey = (target: string) => target.trim().replace(/\s+/g, ' ').toLowerCase()

const BARE_URL = /https?:\/\/[^\s<>"'`\]]+/g
const CJK_TRAILING = new Set([...'。、，；：？！・…‥）】」』〉》'])
const ASCII_TRAILING = new Set([...'.,;:!?'])

/**
 * Bare `http(s)://` URLs as explicit Markdown links where the native autolinker
 * gets the boundary wrong: CJK punctuation right after the URL (`…/path。`) or
 * an unmatched closing parenthesis in CJK text (`（…/path）`) must not be
 * swallowed into the href. By default only those problematic URLs are
 * rewritten and plain ones are left for the native autolinker; `all` rewrites
 * every bare URL (the mobile renderer has no autolinker). Code spans, fences,
 * existing link destinations, and `<…>` autolinks are exempt.
 */
export function linkifyBareUrls(text: string, options?: { all?: boolean }): string {
  if (!text.includes('http')) return text
  return eachOutsideCode(text, (stretch) => stretch.replace(BARE_URL, (whole, offset: number) => {
    const before = stretch[offset - 1]
    // Inside a link destination, an autolink, a link label, or glued to a word: not a bare URL.
    if (before !== undefined && /[A-Za-z0-9\[\]_~!$&'*+,;=:@%/-]/.test(before)) return whole
    if (before === '<' || before === '"' || before === "'") return whole
    if (/\]\(?<?$/.test(stretch.slice(0, offset))) return whole
    let url = whole
    let suffix = ''
    let problematic = false
    // CJK punctuation ends the URL even when more CJK text follows it (`…/path、次`).
    const cjkAt = [...url].findIndex((ch) => CJK_TRAILING.has(ch))
    if (cjkAt > 0) { suffix = url.slice(cjkAt); url = url.slice(0, cjkAt); problematic = true }
    while (url.length > 'https://'.length) {
      const last = url.at(-1)!
      if (CJK_TRAILING.has(last)) problematic = true
      else if (ASCII_TRAILING.has(last)) { /* sentence punctuation, trimmed either way */ }
      else if (last === ')' && url.split(')').length > url.split('(').length) { /* unmatched closer */ }
      else break
      suffix = last + suffix
      url = url.slice(0, -1)
    }
    if (!/^https?:\/\/[^\s/]/.test(url)) return whole
    if (!problematic && !options?.all) return whole
    const label = url.replace(/([\\[\]])/g, '\\$1')
    return `[${label}](${url})${suffix}`
  }))
}
