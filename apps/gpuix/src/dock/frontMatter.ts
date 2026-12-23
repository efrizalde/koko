// YAML front matter for the Markdown preview (#172): split a leading `---` block, model its top-level
// entries as line spans, and rewrite only the entry an edit touches. Unedited entries keep their raw
// lines byte for byte — comments, blank lines and quoting included — the same origin-preservation
// pattern `editor/markdown.ts` uses for blocks, at line-span granularity.
//
// Editable entries are top-level scalars and lists of scalars (block or flow). Nested maps, block
// scalars, anchors/tags and multi-line plain scalars parse as read-only entries: shown, never
// rewritten. Anything this parser cannot model exactly makes the whole block malformed (`null`),
// and the preview falls back to rendering the source as before. Hand-rolled on purpose: the
// round-trip guarantee needs the raw lines, which a YAML library would discard.

export type ScalarStyle = 'plain' | 'single' | 'double'
export type ScalarType = 'string' | 'number' | 'boolean' | 'null' | 'date'

export interface FmScalar {
  /** The decoded value the editor shows and edits. */
  value: string
  style: ScalarStyle
  type: ScalarType
  /** The exact source token (quotes included), without any trailing comment. */
  token: string
  /** A trailing `# …` comment on the same line, with its leading space(s) trimmed to one when rewritten. */
  comment: string | null
}

export interface FmListItem {
  /** Comments and blank lines above the item; preserved, never regenerated. */
  leadRaw: string
  /** The item's own line(s), exactly as written (block items are one line). */
  raw: string
  scalar: FmScalar
  /** Block items: the indentation before `-`. Flow items: unused. */
  indent: string
}

export type FmEntryKind = 'scalar' | 'list' | 'readonly'

export interface FmEntry {
  /** The decoded key. */
  key: string
  /** The exact key token as written (quotes included). */
  keyToken: string
  /** Comments and blank lines above the entry; preserved, never regenerated. */
  leadRaw: string
  /** The entry's own lines, exactly as written. Drafts reconcile against this text. */
  raw: string
  kind: FmEntryKind
  /** Scalar entries only. */
  scalar?: FmScalar
  /** List entries only. */
  items?: FmListItem[]
  /** List entries only: written as `[a, b]` rather than block `- a` lines. */
  flow?: boolean
  /** Read-only entries only: the value text to show (the raw block, trimmed). */
  display?: string
}

export interface FrontMatterDoc {
  /** The opening `---` line, ending included (a BOM rides along when present). */
  openRaw: string
  /** The closing `---` / `...` line, ending included. */
  closeRaw: string
  entries: FmEntry[]
  /** Comments and blank lines after the last entry, before the closing line. */
  tailRaw: string
  /** Everything after the closing line, exactly. */
  body: string
  /** The line ending new lines are written with. */
  newline: string
}

export type FmEdit =
  | { type: 'set-scalar'; entryIndex: number; value: string }
  | { type: 'rename-key'; entryIndex: number; key: string }
  | { type: 'set-list-item'; entryIndex: number; itemIndex: number; value: string }
  | { type: 'remove-list-item'; entryIndex: number; itemIndex: number }
  | { type: 'add-list-item'; entryIndex: number; value: string }
  | { type: 'remove-key'; entryIndex: number }
  | { type: 'add-key'; key: string; value: string }

export type FmEditResult = { ok: true; source: string } | { ok: false; error: string }

/** An in-progress edit in the properties table, anchored to the entry text it started from. */
export interface FmDraft {
  /** The `raw` of the entry the draft belongs to when typing started. */
  entryRaw: string
  field: 'value' | 'key' | 'item'
  /** For `field: 'item'`. */
  itemIndex?: number
  text: string
}

// ------------------------------------------------------------- line spans ----

interface Line {
  /** The line without its ending. */
  text: string
  /** `\n`, `\r\n`, or '' for a final line with no ending. */
  ending: string
  raw: string
}

function splitLines(source: string): Line[] {
  const lines: Line[] = []
  let start = 0
  for (let i = 0; i < source.length; i++) {
    if (source[i] !== '\n') continue
    const crlf = i > start && source[i - 1] === '\r'
    const textEnd = crlf ? i - 1 : i
    lines.push({ text: source.slice(start, textEnd), ending: crlf ? '\r\n' : '\n', raw: source.slice(start, i + 1) })
    start = i + 1
  }
  if (start < source.length) lines.push({ text: source.slice(start), ending: '', raw: source.slice(start) })
  return lines
}

const isBlank = (line: Line) => /^[ \t]*$/.test(line.text)
const isComment = (line: Line) => /^[ \t]*#/.test(line.text)
const indentOf = (text: string) => /^[ ]*/.exec(text)![0].length

// --------------------------------------------------------------- scalars ----

const BOOL = /^(?:true|True|TRUE|false|False|FALSE)$/
const NULL = /^(?:~|null|Null|NULL)$/
const INT = /^[+-]?(?:0|[1-9][0-9_]*)$/
const HEX = /^0x[0-9a-fA-F_]+$/
const OCT = /^0o[0-7_]+$/
const FLOAT = /^[+-]?(?:(?:[0-9][0-9_]*)?\.[0-9_]+|[0-9][0-9_]*\.(?:[0-9_]*)?)(?:[eE][+-]?[0-9]+)?$/
const EXP = /^[+-]?[0-9][0-9_]*(?:\.[0-9_]*)?[eE][+-]?[0-9]+$/
const INF = /^[+-]?(?:\.inf|\.Inf|\.INF)$/
const NAN = /^(?:\.nan|\.NaN|\.NAN)$/
const DATE = /^\d{4}-\d{2}-\d{2}(?:[Tt ]\d{2}:\d{2}:\d{2}(?:\.\d+)?(?:[Zz]|[+-]\d{2}(?::?\d{2})?)?)?$/

/** The YAML core-schema type a plain scalar reads as. */
export function plainType(text: string): ScalarType {
  if (text === '' || NULL.test(text)) return 'null'
  if (BOOL.test(text)) return 'boolean'
  if (INT.test(text) || HEX.test(text) || OCT.test(text) || FLOAT.test(text) || EXP.test(text) || INF.test(text) || NAN.test(text)) return 'number'
  if (DATE.test(text)) return 'date'
  return 'string'
}

const DOUBLE_ESCAPES: Record<string, string> = { '0': '\0', a: '\x07', b: '\b', t: '\t', '\t': '\t', n: '\n', v: '\x0b', f: '\f', r: '\r', e: '\x1b', ' ': ' ', '"': '"', '/': '/', '\\': '\\', N: '\x85', _: '\xa0' }

/** Parse a double-quoted token starting at `start`; returns the decoded value and the offset past the closing quote. */
function parseDouble(text: string, start: number): { value: string; end: number } | null {
  let value = ''
  let i = start + 1
  while (i < text.length) {
    const ch = text[i]!
    if (ch === '"') return { value, end: i + 1 }
    if (ch === '\\') {
      const esc = text[i + 1]
      if (esc === undefined) return null
      if (esc === 'x' || esc === 'u' || esc === 'U') {
        const width = esc === 'x' ? 2 : esc === 'u' ? 4 : 8
        const hex = text.slice(i + 2, i + 2 + width)
        if (!new RegExp(`^[0-9a-fA-F]{${width}}$`).test(hex)) return null
        value += String.fromCodePoint(parseInt(hex, 16))
        i += 2 + width
        continue
      }
      const decoded = DOUBLE_ESCAPES[esc]
      if (decoded === undefined) return null
      value += decoded
      i += 2
      continue
    }
    value += ch
    i++
  }
  return null
}

/** Parse a single-quoted token starting at `start` (`''` is an escaped quote). */
function parseSingle(text: string, start: number): { value: string; end: number } | null {
  let value = ''
  let i = start + 1
  while (i < text.length) {
    if (text[i] === "'") {
      if (text[i + 1] === "'") { value += "'"; i += 2; continue }
      return { value, end: i + 1 }
    }
    value += text[i]
    i++
  }
  return null
}

/** Split `value # comment` into the value part and the comment (plain scalars only). */
function splitPlainComment(text: string): { token: string; comment: string | null } {
  const at = text.indexOf(' #')
  if (at < 0) return { token: text.trimEnd(), comment: null }
  return { token: text.slice(0, at).trimEnd(), comment: text.slice(at + 1).trimEnd() }
}

/**
 * Parse one scalar token (the text after `key: ` or after `- `, comment included).
 * Null when the text is not a simple scalar: a flow collection, an anchor/tag/alias, a block
 * scalar indicator, or a mapping (`a: b` in a list item).
 */
function parseScalar(raw: string): FmScalar | null {
  const text = raw.trim()
  if (text === '') return { value: '', style: 'plain', type: 'null', token: '', comment: null }
  if (text.startsWith('"') || text.startsWith("'")) {
    const parsed = text.startsWith('"') ? parseDouble(text, 0) : parseSingle(text, 0)
    if (!parsed) return null
    const rest = text.slice(parsed.end).trim()
    if (rest !== '' && !rest.startsWith('#')) return null
    return { value: parsed.value, style: text.startsWith('"') ? 'double' : 'single', type: 'string', token: text.slice(0, parsed.end), comment: rest || null }
  }
  const { token, comment } = splitPlainComment(text)
  if (token === '') return { value: '', style: 'plain', type: 'null', token: '', comment }
  // Indicators that make this something other than a plain scalar.
  if (/^[&*!|>%@`[\]{},]/.test(token)) return null
  if (/^[-?:](?:\s|$)/.test(token)) return null
  if (token.includes(': ') || token.endsWith(':')) return null
  if (token === '---' || token === '...') return null
  return { value: token, style: 'plain', type: plainType(token), token, comment }
}

function doubleQuote(value: string): string {
  let out = '"'
  for (const ch of value) {
    const code = ch.codePointAt(0)!
    if (ch === '"') out += '\\"'
    else if (ch === '\\') out += '\\\\'
    else if (ch === '\n') out += '\\n'
    else if (ch === '\r') out += '\\r'
    else if (ch === '\t') out += '\\t'
    else if (ch === '\0') out += '\\0'
    else if (code < 0x20 || code === 0x7f) out += `\\x${code.toString(16).padStart(2, '0')}`
    else out += ch
  }
  return out + '"'
}

/** Whether plain writing would change what YAML reads back. */
function plainUnsafe(value: string): boolean {
  if (value === '') return true
  if (value !== value.trim()) return true
  if (/[\n\r\t\0-\x08\x0b\x0c\x0e-\x1f\x7f]/.test(value)) return true
  if (/^[&*!|>%@`[\]{},#]/.test(value)) return true
  if (/^[-?:](?:\s|$)/.test(value)) return true
  if (value.startsWith('"') || value.startsWith("'")) return true
  if (value.includes(': ') || value.endsWith(':')) return true
  if (value.includes(' #')) return true
  if (value === '---' || value === '...') return true
  return false
}

/**
 * Write an edited value. The original scalar's type is preserved where the new text still parses
 * as that type: a quoted string stays quoted (in its own style), a plain string that now reads as
 * a boolean/number/null/date is double-quoted so it stays a string, and plain is double-quoted
 * whenever YAML would misread it (empty, a leading indicator, `: `, a trailing `:`, ` #`, …).
 */
/** YAML 1.1 boolean words the core schema reads as strings; quoted so a string stays a string for 1.1 readers too. */
const YAML11_BOOL = /^(?:y|Y|yes|Yes|YES|n|N|no|No|NO|on|On|ON|off|Off|OFF)$/

export function quoteScalar(value: string, original?: Pick<FmScalar, 'style' | 'type'> & { token?: string }): string {
  if (original?.style === 'single' && !/[\n\r]/.test(value)) return `'${value.replaceAll("'", "''")}'`
  if (original?.style === 'double') return doubleQuote(value)
  // A cleared null stays null, in its own spelling (`~`, `null`, or nothing).
  if (value === '' && original?.type === 'null') return original.token ?? '~'
  if (plainUnsafe(value)) return doubleQuote(value)
  if (original?.type === 'string' && YAML11_BOOL.test(value)) return doubleQuote(value)
  const reads = plainType(value)
  if (original && original.type === reads) return value
  // A plain string edited into text YAML reads as another type stays a string.
  if (original?.type === 'string' && reads !== 'string') return doubleQuote(value)
  // A plain null/number/bool/date edited into other text takes the new text's own reading.
  return value
}

// ------------------------------------------------------------------ keys ----

/** Parse the key at the start of a top-level line; returns the decoded key, its token, and the offset of the colon. */
function parseKey(text: string): { key: string; token: string; colon: number } | null {
  if (text.startsWith('"') || text.startsWith("'")) {
    const parsed = text.startsWith('"') ? parseDouble(text, 0) : parseSingle(text, 0)
    if (!parsed) return null
    let i = parsed.end
    while (text[i] === ' ') i++
    if (text[i] !== ':') return null
    if (text[i + 1] !== undefined && text[i + 1] !== ' ' && text[i + 1] !== '\t') return null
    return { key: parsed.value, token: text.slice(0, parsed.end), colon: i }
  }
  for (let i = 0; i < text.length; i++) {
    const ch = text[i]!
    if (ch === ':' && (text[i + 1] === undefined || text[i + 1] === ' ' || text[i + 1] === '\t')) {
      const token = text.slice(0, i).trimEnd()
      if (token === '' || token.includes(' #')) return null
      if (/^[&*!|>%@`[\]{},#]/.test(token) || /^[-?:](?:\s|$)/.test(token)) return null
      return { key: token, token, colon: i }
    }
    if (ch === '#' && i > 0 && text[i - 1] === ' ') return null
  }
  return null
}

/** The key error for `key` against `doc` (excluding `excludeIndex`), or null when it is usable. */
export function validateKey(doc: FrontMatterDoc, key: string, excludeIndex = -1): string | null {
  const trimmed = key.trim()
  if (trimmed === '') return 'A key cannot be empty.'
  if (/[\n\r]/.test(key)) return 'A key cannot contain a line break.'
  const at = doc.entries.findIndex((entry, i) => i !== excludeIndex && entry.key === trimmed)
  if (at >= 0) return `“${trimmed}” is already a property.`
  return null
}

function keyTokenFor(key: string): string {
  const trimmed = key.trim()
  return plainUnsafe(trimmed) || /^(?:y|yes|n|no|true|false|on|off|null|~)$/i.test(trimmed) ? doubleQuote(trimmed) : trimmed
}

// -------------------------------------------------------------- splitting ----

const OPEN = /^\uFEFF?---[ \t]*(?:#.*)?$/
const CLOSE = /^(?:---|\.\.\.)[ \t]*(?:#.*)?$/

/**
 * Split a leading front-matter block off `source`. Null when there is none, or when the block is
 * malformed in a way this parser cannot model exactly — the preview then renders the source as
 * it did before front matter was understood.
 */
export function splitFrontMatter(source: string): FrontMatterDoc | null {
  const lines = splitLines(source)
  const first = lines[0]
  if (!first || !OPEN.test(first.text)) return null
  let closeAt = -1
  for (let i = 1; i < lines.length; i++) {
    if (CLOSE.test(lines[i]!.text)) { closeAt = i; break }
  }
  if (closeAt < 0) return null
  const inner = lines.slice(1, closeAt)
  const parsed = parseEntries(inner)
  if (!parsed) return null
  const newline = first.ending || inner.find((l) => l.ending)?.ending || '\n'
  return {
    openRaw: first.raw,
    closeRaw: lines[closeAt]!.raw,
    entries: parsed.entries,
    tailRaw: parsed.tailRaw,
    body: lines.slice(closeAt + 1).map((l) => l.raw).join(''),
    newline,
  }
}

/** Reassemble a document; with no edits this is the original source, byte for byte. */
export function serializeFrontMatter(doc: FrontMatterDoc): string {
  return doc.openRaw + doc.entries.map((e) => e.leadRaw + e.raw).join('') + doc.tailRaw + doc.closeRaw + doc.body
}

function parseEntries(lines: Line[]): { entries: FmEntry[]; tailRaw: string } | null {
  const entries: FmEntry[] = []
  let lead: Line[] = []
  let baseIndent: number | null = null
  let i = 0
  const rawOf = (span: Line[]) => span.map((l) => l.raw).join('')
  while (i < lines.length) {
    const line = lines[i]!
    if (isBlank(line) || isComment(line)) { lead.push(line); i++; continue }
    if (line.text.startsWith('\t') || /^ +\t/.test(line.text)) return null
    const indent = indentOf(line.text)
    if (baseIndent === null) baseIndent = indent
    if (indent !== baseIndent) return null
    const text = line.text.slice(indent)
    if (text.startsWith('- ') || text === '-' || text.startsWith('? ')) {
      // A top-level list or explicit key is not a properties mapping.
      if (text.startsWith('? ')) {
        const span = [line]
        i++
        while (i < lines.length && (isBlank(lines[i]!) || isComment(lines[i]!) || indentOf(lines[i]!.text) > baseIndent)) { span.push(lines[i]!); i++ }
        entries.push({ key: text.slice(2).trim(), keyToken: text.slice(2).trim(), leadRaw: rawOf(lead), raw: rawOf(span), kind: 'readonly', display: span.map((l) => l.text).join('\n').trim() })
        lead = []
        continue
      }
      return null
    }
    const key = parseKey(text)
    if (!key) return null
    const afterColon = text.slice(key.colon + 1)
    const inline = afterColon.trim()
    const span: Line[] = [line]
    i++
    // Following lines that belong to this entry: indented past the key, list items at the key's
    // own indent, and blank/comment lines between them (kept only when more entry lines follow).
    const following: Line[] = []
    let pending: Line[] = []
    while (i < lines.length) {
      const next = lines[i]!
      if (isBlank(next) || isComment(next)) { pending.push(next); i++; continue }
      const nextIndent = indentOf(next.text)
      const nextText = next.text.slice(nextIndent)
      const isItem = nextIndent >= baseIndent && (nextText.startsWith('- ') || nextText === '-')
      if (nextIndent > baseIndent || isItem) { following.push(...pending, next); pending = []; i++; continue }
      break
    }
    // `pending` lines after the entry's last own line belong to the next entry's lead.
    const entry = buildEntry(key, inline, span, following, baseIndent, rawOf)
    if (!entry) return null
    entry.leadRaw = rawOf(lead)
    entries.push(entry)
    lead = pending
  }
  return { entries, tailRaw: rawOf(lead) }
}

function buildEntry(
  key: { key: string; token: string; colon: number },
  inline: string,
  head: Line[],
  following: Line[],
  baseIndent: number,
  rawOf: (span: Line[]) => string,
): FmEntry | null {
  const base = { key: key.key, keyToken: key.token, leadRaw: '', raw: rawOf([...head, ...following]) }
  const readonly = (): FmEntry => ({
    ...base, kind: 'readonly',
    display: [...head, ...following].map((l) => l.text).join('\n').trim().slice(base.keyToken.length).replace(/^:\s*/, '').trim() || [...head, ...following].map((l) => l.text).join('\n').trim(),
  })
  const content = following.filter((l) => !isBlank(l) && !isComment(l))

  if (inline !== '' && !inline.startsWith('#')) {
    // A block scalar, an anchor/tag/alias, or a flow mapping: shown, never rewritten.
    if (/^[|>][+-]?\d*\s*(?:#.*)?$/.test(inline) || /^[&*!]/.test(inline) || inline.startsWith('{')) return readonly()
    if (inline.startsWith('[')) {
      // A flow list, possibly spanning lines until the brackets balance.
      const flowText = [inline, ...following.map((l) => l.text.trim())].join(' ')
      const items = parseFlowList(flowText)
      if (!items) return readonly()
      return { ...base, kind: 'list', flow: true, items }
    }
    const scalar = parseScalar(inline)
    if (!scalar) return readonly()
    // A plain scalar that continues on following lines is a multi-line scalar: read-only.
    if (content.length > 0) return readonly()
    return { ...base, kind: 'scalar', scalar }
  }

  if (content.length === 0) {
    // `key:` alone (or with only a comment): a null scalar, editable.
    const comment = inline.startsWith('#') ? inline : null
    return { ...base, kind: 'scalar', scalar: { value: '', style: 'plain', type: 'null', token: '', comment } }
  }

  const firstContent = content[0]!
  const firstIndent = indentOf(firstContent.text)
  const firstText = firstContent.text.slice(firstIndent)
  if (firstText.startsWith('- ') || firstText === '-') {
    const items = parseBlockList(following, firstIndent, rawOf)
    if (!items) return readonly()
    return { ...base, kind: 'list', flow: false, items }
  }
  // A nested map or a multi-line plain scalar.
  return readonly()
}

/** Block list items (`- scalar`), or null when any item is not a simple scalar. */
function parseBlockList(following: Line[], itemIndent: number, rawOf: (span: Line[]) => string): FmListItem[] | null {
  const items: FmListItem[] = []
  let lead: Line[] = []
  for (const line of following) {
    if (isBlank(line) || isComment(line)) { lead.push(line); continue }
    const indent = indentOf(line.text)
    const text = line.text.slice(indent)
    if (indent !== itemIndent || !(text.startsWith('- ') || text === '-')) return null
    const scalar = parseScalar(text === '-' ? '' : text.slice(2))
    if (!scalar) return null
    items.push({ leadRaw: rawOf(lead), raw: line.raw, scalar, indent: line.text.slice(0, indent) })
    lead = []
  }
  // Trailing blank/comment lines after the last item stay with the entry's raw span; fold them
  // into the last item's raw so a rewrite of another item keeps them. They are not item lead.
  if (lead.length && items.length) items[items.length - 1]!.raw += rawOf(lead)
  return items
}

/** Flow list items (`[a, "b"]`), or null when any item is not a simple scalar. */
function parseFlowList(text: string): FmListItem[] | null {
  let depth = 0
  let end = -1
  for (let i = 0; i < text.length; i++) {
    const ch = text[i]!
    if (ch === '"' || ch === "'") {
      const parsed = ch === '"' ? parseDouble(text, i) : parseSingle(text, i)
      if (!parsed) return null
      i = parsed.end - 1
      continue
    }
    if (ch === '[') depth++
    if (ch === ']') { depth--; if (depth === 0) { end = i; break } }
  }
  if (end < 0) return null
  const rest = text.slice(end + 1).trim()
  if (rest !== '' && !rest.startsWith('#')) return null
  const innerText = text.slice(1, end).trim()
  if (innerText === '') return []
  const parts: string[] = []
  let current = ''
  let nested = 0
  for (let i = 0; i < innerText.length; i++) {
    const ch = innerText[i]!
    if (ch === '"' || ch === "'") {
      const parsed = ch === '"' ? parseDouble(innerText, i) : parseSingle(innerText, i)
      if (!parsed) return null
      current += innerText.slice(i, parsed.end)
      i = parsed.end - 1
      continue
    }
    if (ch === '[' || ch === '{') nested++
    if (ch === ']' || ch === '}') nested--
    if (ch === ',' && nested === 0) { parts.push(current); current = ''; continue }
    current += ch
  }
  parts.push(current)
  const items: FmListItem[] = []
  for (const part of parts) {
    const scalar = parseScalar(part)
    if (!scalar || scalar.token === '') return null
    items.push({ leadRaw: '', raw: scalar.token, scalar, indent: '' })
  }
  return items
}

// ----------------------------------------------------------------- edits ----

function withComment(text: string, comment: string | null): string {
  return comment ? `${text} ${comment}` : text
}

function scalarLine(doc: FrontMatterDoc, entry: FmEntry, value: string): string {
  const scalar = entry.scalar!
  const written = value === '' && scalar.type === 'null' && scalar.token === '' ? '' : quoteScalar(value, scalar)
  const head = written === '' ? `${entry.keyToken}:` : `${entry.keyToken}: ${written}`
  return withComment(head, scalar.comment) + doc.newline
}

function flowLine(doc: FrontMatterDoc, entry: FmEntry, tokens: string[]): string {
  const comment = entryComment(entry)
  return withComment(`${entry.keyToken}: [${tokens.join(', ')}]`, comment) + doc.newline
}

function entryComment(entry: FmEntry): string | null {
  const first = entry.raw.split('\n')[0] ?? ''
  const at = first.indexOf(' #')
  return at >= 0 ? first.slice(at + 1).trimEnd() : null
}

function blockItemLine(doc: FrontMatterDoc, item: FmListItem, value: string): string {
  const written = quoteScalar(value, item.scalar)
  return withComment(written === '' ? `${item.indent}-` : `${item.indent}- ${written}`, item.scalar.comment) + doc.newline
}

function rebuild(doc: FrontMatterDoc, entries: FmEntry[]): string {
  return serializeFrontMatter({ ...doc, entries })
}

function checkValue(value: string): string | null {
  if (/[\n\r]/.test(value)) return 'A value cannot contain a line break.'
  return null
}

/** Apply one edit, rewriting only the touched entry's lines. Errors are inline-ready messages. */
export function applyEntryEdit(doc: FrontMatterDoc, edit: FmEdit): FmEditResult {
  const entries: FmEntry[] = doc.entries.map((e) => ({ ...e, ...(e.items ? { items: e.items.map((item) => ({ ...item })) } : {}) }))
  const entryAt = (index: number) => entries[index]

  switch (edit.type) {
    case 'set-scalar': {
      const entry = entryAt(edit.entryIndex)
      if (!entry || entry.kind !== 'scalar') return { ok: false, error: 'That property cannot be edited here.' }
      const bad = checkValue(edit.value)
      if (bad) return { ok: false, error: bad }
      entry.raw = scalarLine(doc, entry, edit.value)
      return { ok: true, source: rebuild(doc, entries) }
    }
    case 'rename-key': {
      const entry = entryAt(edit.entryIndex)
      if (!entry) return { ok: false, error: 'That property is gone.' }
      const bad = validateKey(doc, edit.key, edit.entryIndex)
      if (bad) return { ok: false, error: bad }
      const token = keyTokenFor(edit.key)
      // Replace only the key token on the entry's first line; the rest is untouched.
      const lines = splitLines(entry.raw)
      const first = lines[0]!
      const indent = first.text.slice(0, indentOf(first.text))
      const parsed = parseKey(first.text.slice(indent.length))
      if (!parsed) return { ok: false, error: 'That property cannot be renamed here.' }
      const rest = first.text.slice(indent.length + parsed.token.length)
      lines[0] = { ...first, text: indent + token + rest, raw: indent + token + rest + first.ending }
      entry.raw = lines.map((l) => l.raw).join('')
      entry.key = edit.key.trim()
      entry.keyToken = token
      return { ok: true, source: rebuild(doc, entries) }
    }
    case 'set-list-item': {
      const entry = entryAt(edit.entryIndex)
      const item = entry?.items?.[edit.itemIndex]
      if (!entry || entry.kind !== 'list' || !item) return { ok: false, error: 'That item cannot be edited here.' }
      const bad = checkValue(edit.value)
      if (bad) return { ok: false, error: bad }
      if (entry.flow) {
        const tokens = entry.items!.map((it, i) => (i === edit.itemIndex ? quoteScalar(edit.value, it.scalar) : it.scalar.token))
        entry.raw = flowLine(doc, entry, tokens)
        item.scalar = { ...item.scalar, value: edit.value, token: tokens[edit.itemIndex]! }
      } else {
        item.raw = blockItemLine(doc, item, edit.value)
        entry.raw = entryHeadRaw(entry) + entry.items!.map((it) => it.leadRaw + it.raw).join('')
      }
      return { ok: true, source: rebuild(doc, entries) }
    }
    case 'remove-list-item': {
      const entry = entryAt(edit.entryIndex)
      if (!entry || entry.kind !== 'list' || !entry.items?.[edit.itemIndex]) return { ok: false, error: 'That item is gone.' }
      const remaining = entry.items.filter((_, i) => i !== edit.itemIndex)
      entry.items = remaining
      entry.raw = remaining.length === 0
        ? flowLine(doc, entry, [])
        : entry.flow
          ? flowLine(doc, entry, remaining.map((it) => it.scalar.token))
          : entryHeadRaw(entry) + remaining.map((it) => it.leadRaw + it.raw).join('')
      entry.flow = entry.flow || remaining.length === 0
      return { ok: true, source: rebuild(doc, entries) }
    }
    case 'add-list-item': {
      const entry = entryAt(edit.entryIndex)
      if (!entry || entry.kind !== 'list') return { ok: false, error: 'That property is not a list.' }
      const bad = checkValue(edit.value)
      if (bad) return { ok: false, error: bad }
      const token = quoteScalar(edit.value)
      if (entry.flow) {
        entry.raw = flowLine(doc, entry, [...entry.items!.map((it) => it.scalar.token), token])
      } else {
        const indent = entry.items!.at(-1)?.indent ?? '  '
        const item: FmListItem = { leadRaw: '', raw: `${indent}- ${token}${doc.newline}`, scalar: { value: edit.value, style: 'plain', type: plainType(edit.value), token, comment: null }, indent }
        entry.items = [...entry.items!, item]
        entry.raw = entryHeadRaw(entry) + entry.items.map((it) => it.leadRaw + it.raw).join('')
      }
      return { ok: true, source: rebuild(doc, entries) }
    }
    case 'remove-key': {
      if (!entryAt(edit.entryIndex)) return { ok: false, error: 'That property is gone.' }
      entries.splice(edit.entryIndex, 1)
      return { ok: true, source: rebuild(doc, entries) }
    }
    case 'add-key': {
      const badKey = validateKey(doc, edit.key)
      if (badKey) return { ok: false, error: badKey }
      const badValue = checkValue(edit.value)
      if (badValue) return { ok: false, error: badValue }
      const token = keyTokenFor(edit.key)
      const written = quoteScalar(edit.value)
      const entry: FmEntry = {
        key: edit.key.trim(), keyToken: token, leadRaw: '', kind: 'scalar',
        raw: `${token}: ${written}${doc.newline}`,
        scalar: { value: edit.value, style: 'plain', type: plainType(edit.value), token: written, comment: null },
      }
      entries.push(entry)
      return { ok: true, source: rebuild(doc, entries) }
    }
  }
}

/** A block list entry's first line(s): everything before the first item's lead. */
function entryHeadRaw(entry: FmEntry): string {
  const first = entry.items?.[0]
  if (!first) return entry.raw
  const at = entry.raw.indexOf(first.leadRaw + first.raw)
  return at >= 0 ? entry.raw.slice(0, at) : entry.raw.split('\n')[0] + '\n'
}

// ---------------------------------------------------------------- drafts ----

/**
 * Reconcile in-progress drafts with a fresh parse (the buffer changed under the table). A draft
 * survives when its entry's raw text is unchanged — matched by that text, so a moved entry keeps
 * its draft — and is dropped when the entry itself changed, rather than clobbering the new text.
 */
export function reconcileDrafts(doc: FrontMatterDoc, drafts: FmDraft[]): { kept: (FmDraft & { entryIndex: number })[]; dropped: FmDraft[] } {
  const used = new Set<number>()
  const kept: (FmDraft & { entryIndex: number })[] = []
  const dropped: FmDraft[] = []
  for (const draft of drafts) {
    const at = doc.entries.findIndex((entry, i) => !used.has(i) && entry.raw === draft.entryRaw)
    if (at < 0) { dropped.push(draft); continue }
    used.add(at)
    kept.push({ ...draft, entryIndex: at })
  }
  return { kept, dropped }
}

/** Commit a draft against the fresh document: locate its entry by raw text, then edit that span. */
export function applyDraft(doc: FrontMatterDoc, draft: FmDraft): FmEditResult {
  const entryIndex = doc.entries.findIndex((entry) => entry.raw === draft.entryRaw)
  if (entryIndex < 0) return { ok: false, error: 'This property changed elsewhere; your edit was not applied.' }
  if (draft.field === 'key') return applyEntryEdit(doc, { type: 'rename-key', entryIndex, key: draft.text })
  if (draft.field === 'item') return applyEntryEdit(doc, { type: 'set-list-item', entryIndex, itemIndex: draft.itemIndex ?? -1, value: draft.text })
  return applyEntryEdit(doc, { type: 'set-scalar', entryIndex, value: draft.text })
}

// ---------------------------------------------------------------- folded panel ----

/** One or two properties cost less open than a fold control hunt; more start folded (#1609). */
export function frontMatterStartsOpen(count: number): boolean {
  return count <= 2
}

const SUMMARY_KEYS = ['status', 'type', 'created']

/**
 * The folded header summary: the values people scan for, in a fixed order, scalar entries with a
 * non-empty value only. Empty when none of them is present, so the header shows just the count.
 */
export function frontMatterSummary(doc: FrontMatterDoc): string {
  const parts: string[] = []
  for (const wanted of SUMMARY_KEYS) {
    const entry = doc.entries.find((e) => e.key.toLowerCase() === wanted && e.kind === 'scalar' && e.scalar!.value.trim() !== '')
    if (!entry) continue
    const value = entry.scalar!.value.trim()
    parts.push(`${entry.key}: ${value.length > 32 ? `${value.slice(0, 32)}…` : value}`)
  }
  return parts.join(' · ')
}
