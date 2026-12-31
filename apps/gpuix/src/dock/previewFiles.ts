// Read-only file previews beyond Markdown (#48): delimited tables, SVG artwork,
// HTML reports and RTF documents. Table and HTML parsing is pure text work with hard bounds, so
// a malformed or huge file fails with a named limit instead of a blank pane. SVG
// goes through the same whitelist rebuild as transcript fences (`svgFence.ts`):
// scripts, event handlers, links and external references never reach the renderer,
// so previewing cannot execute or fetch. HTML is rebuilt the same way: only text
// blocks survive, every attribute is dropped, so a report cannot run a script,
// load a resource or navigate away from the file.
import { renderSvgFence, type SvgFenceResult } from '../../../../packages/koko-client/src/svgFence.ts'

export type PreviewKind = 'markdown' | 'table' | 'svg' | 'html' | 'rtf'

/** The preview a file path opens with, or null when it opens as source. */
export function previewKind(path: string): PreviewKind | null {
  if (/\.(md|mdx|markdown)$/i.test(path)) return 'markdown'
  if (/\.(csv|tsv)$/i.test(path)) return 'table'
  if (/\.svg$/i.test(path)) return 'svg'
  if (/\.html?$/i.test(path)) return 'html'
  if (/\.rtf$/i.test(path)) return 'rtf'
  return null
}

const ARCHIVE_FILE = /\.(zip|tar|tgz|gz|bz2|xz|zst|7z|rar|jar|war|ear|epub|dmg|iso)$/i
const ZIP_CONTAINER_FILE = /\.(zip|jar|war|ear)$/i

/** ZIP containers Koko can list without unpacking (#48); other archives keep the plain note. */
export function isZipContainer(path: string): boolean {
  return ZIP_CONTAINER_FILE.test(path)
}
const OFFICE_FILE = /\.(doc|docx|docm|dotm|odt|xls|xlsx|xlsm|xlsb|xltm|ods|ppt|pptx|pptm|potm|ppsx|ppsm|odp)$/i

/**
 * Archives and office documents never open in an outside app on their own
 * (#48): opening one can run macros or unpack untrusted entries, so that
 * step stays a deliberate click until Koko previews them itself.
 */
export function opensOutsideOnOpen(path: string): boolean {
  return !ARCHIVE_FILE.test(path) && !OFFICE_FILE.test(path)
}

export function fileSizeLabel(size: number): string {
  if (size < 1024) return `${size} B`
  const units = ['KB', 'MB', 'GB', 'TB', 'PB']
  let value = size / 1024
  let unit = units[0]!
  for (const next of units.slice(1)) {
    // Promote at 1023.5, so a file just under 1 MB reads 1 MB,
    // never 1024 KB.
    if (value < 1023.5) break
    value /= 1024
    unit = next
  }
  return `${value >= 100 ? Math.round(value) : Math.round(value * 10) / 10} ${unit}`
}

/** What the pane says for a binary file Koko cannot preview yet (#48). */
export function binaryFileNote(path: string, size: number): { title: string; body: string } {
  const label = fileSizeLabel(size)
  if (ARCHIVE_FILE.test(path)) {
    return { title: 'Archive file', body: isZipContainer(path)
      ? `${label}. Koko could not list this archive, and nothing in this file has been unpacked.`
      : `${label}. Koko does not preview archives yet, and nothing in this file has been unpacked.` }
  }
  if (OFFICE_FILE.test(path)) {
    return { title: 'Office document', body: `${label}. Koko does not preview office documents yet, and no macros or scripts in this file have run.` }
  }
  // Other binary files keep the copy they had before this hold: they still
  // open outside on their own, so the pane only points at the editor.
  return { title: 'Binary file', body: 'Open this file in your editor to view it.' }
}

/**
 * A long archive entry name cut from the middle to `budget` characters, so the
 * final segment and its extension stay readable instead of tail-truncating away.
 * The tail keeps at least the last segment when it fits the tail share; a single
 * segment longer than that keeps its ending, extension included.
 */
export function middleTruncateName(name: string, budget: number): string {
  const chars = [...name]
  if (chars.length <= budget || budget < 8) return name
  // Keep the whole final segment when it fits beside a readable head; otherwise
  // the tail takes the larger share so the ending and extension survive.
  const trimmed = name.endsWith('/') ? name.slice(0, -1) : name
  const finalSegment = trimmed.length - trimmed.lastIndexOf('/') - 1 + (name.endsWith('/') ? 1 : 0)
  const tailBudget = finalSegment > 0 && finalSegment <= budget - 9
    ? finalSegment
    : Math.max(4, Math.floor((budget - 1) * 0.6))
  const headBudget = Math.max(1, budget - 1 - tailBudget)
  return `${chars.slice(0, headBudget).join('')}…${chars.slice(-tailBudget).join('')}`
}

/** Break chances after each slash and hyphen, so a wrapped tooltip breaks there before mid-word. */
export function breakablePath(name: string): string {
  return name.replaceAll('/', '/\u200b').replaceAll('-', '-\u200b')
}

/** Columns drawn at once; wider tables say so and keep the rest in Raw. */
export const TABLE_COLUMN_CAP = 32
/** Rows drawn per page; sorting still covers every parsed row. */
export const TABLE_PAGE_ROWS = 100
/** Parsed-row bound: the file read itself caps at 2 MB, this caps the row objects. */
export const TABLE_ROW_CAP = 50_000

export interface TablePreview {
  header: string[]
  rows: string[][]
  /** Columns in the file, before the draw cap. */
  columns: number
  /** Rows dropped past `TABLE_ROW_CAP`, 0 when the whole file parsed. */
  droppedRows: number
}

export type TableParse = { ok: true; table: TablePreview } | { ok: false; error: string }

/**
 * Parse CSV/TSV text: quoted fields with doubled quotes, embedded delimiters and
 * newlines, CRLF or LF endings, and a leading BOM. The first row is the header;
 * ragged rows pad to the widest row so no cell is silently lost.
 */
export function parseTable(source: string, path: string): TableParse {
  const delimiter = /\.tsv$/i.test(path) ? '\t' : ','
  const text = source.startsWith('\uFEFF') ? source.slice(1) : source
  if (!text.trim()) return { ok: false, error: 'This table is empty. Switch to Raw to see the file.' }
  const parsed: string[][] = []
  let row: string[] = [], field = '', quoted = false, fieldQuoted = false, droppedRows = 0
  const endField = () => { row.push(field); field = ''; fieldQuoted = false }
  const endRow = () => {
    endField()
    // Blank lines carry no data; a lone empty field between rows is spacing, not a record.
    if (!(row.length === 1 && row[0] === '')) {
      if (parsed.length <= TABLE_ROW_CAP) parsed.push(row)
      else droppedRows++
    }
    row = []
  }
  for (let at = 0; at < text.length; at++) {
    const ch = text[at]!
    if (quoted) {
      if (ch === '"') {
        if (text[at + 1] === '"') { field += '"'; at++ }
        else quoted = false
      } else field += ch
      continue
    }
    if (ch === '"' && field === '' && !fieldQuoted) { quoted = true; fieldQuoted = true; continue }
    if (ch === delimiter) { endField(); continue }
    if (ch === '\r' || ch === '\n') {
      if (ch === '\r' && text[at + 1] === '\n') at++
      endRow()
      continue
    }
    field += ch
  }
  if (quoted) return { ok: false, error: 'A quoted field never closes, so this table cannot be previewed. Switch to Raw to see the file.' }
  if (field !== '' || row.length) endRow()
  if (!parsed.length) return { ok: false, error: 'This table is empty. Switch to Raw to see the file.' }
  const columns = Math.max(...parsed.map((cells) => cells.length))
  const width = Math.min(columns, TABLE_COLUMN_CAP)
  const pad = (cells: string[]) => Array.from({ length: width }, (_, i) => cells[i] ?? '')
  const [head, ...body] = parsed
  return {
    ok: true,
    table: {
      header: pad(head!).map((name, i) => name.trim() || `Column ${i + 1}`),
      rows: body.map(pad),
      columns,
      droppedRows,
    },
  }
}

const NUMBER = /^[+-]?(\d+\.?\d*|\.\d+)([eE][+-]?\d+)?%?$/

/** Stable sort by one column: numbers numerically, text naturally, empties last either way. */
export function sortTableRows(rows: string[][], column: number, direction: 'asc' | 'desc'): string[][] {
  const sign = direction === 'asc' ? 1 : -1
  return rows
    .map((cells, index) => ({ cells, index }))
    .sort((a, b) => {
      const left = (a.cells[column] ?? '').trim(), right = (b.cells[column] ?? '').trim()
      if (!left || !right) return left === right ? a.index - b.index : left ? -1 : 1
      const compared = NUMBER.test(left) && NUMBER.test(right)
        ? Number.parseFloat(left) - Number.parseFloat(right)
        : left.localeCompare(right, undefined, { numeric: true, sensitivity: 'base' })
      return compared === 0 ? a.index - b.index : sign * compared
    })
    .map(({ cells }) => cells)
}

/** A rectangular cell selection in a table preview: the anchor cell and the cell the selection extends to. */
export interface CellSelection {
  anchorRow: number
  anchorColumn: number
  focusRow: number
  focusColumn: number
}

/** The inclusive bounds of a selection, whichever corner the anchor sits in. */
export function selectionBounds(selection: CellSelection) {
  return {
    firstRow: Math.min(selection.anchorRow, selection.focusRow),
    lastRow: Math.max(selection.anchorRow, selection.focusRow),
    firstColumn: Math.min(selection.anchorColumn, selection.focusColumn),
    lastColumn: Math.max(selection.anchorColumn, selection.focusColumn),
  }
}

/**
 * The selected cells as tab-separated text, ready to paste into a spreadsheet.
 * Values keep their spelling (a CSV cell is data, not Markdown); only tabs and
 * line breaks inside a cell flatten to spaces, since either would split the
 * paste into extra cells. A cell a spreadsheet would read as a formula gets a
 * leading apostrophe, the same guard transcript table copy uses.
 */
export function selectedCellsTsv(rows: string[][], selection: CellSelection): string {
  const { firstRow, lastRow, firstColumn, lastColumn } = selectionBounds(selection)
  const field = (cell: string) => {
    const text = cell.replace(/[\t\r\n]+/g, ' ')
    // A plain negative number stays a number; `-2+3` is a formula, `-2` is data.
    const formula = /^\s*[=+@]/.test(text) || (/^\s*-/.test(text) && !NUMBER.test(text.trim()))
    return formula ? `'${text}` : text
  }
  return rows
    .slice(firstRow, lastRow + 1)
    .map((cells) => Array.from({ length: lastColumn - firstColumn + 1 }, (_, i) => field(cells[firstColumn + i] ?? '')).join('\t'))
    .join('\n')
}

/** One SVG file as a drawable picture, or the reason it stays source. Never the raw markup. */
export function sanitizeSvgFile(source: string, dark: boolean, ink: string): SvgFenceResult {
  return renderSvgFence(source, dark, ink)
}

/** Blocks drawn at once; the rest stays in Source and the footer says so. */
export const HTML_BLOCK_CAP = 2_000
/** Rows drawn in one HTML table; wider or longer tables keep the rest in Source. */
export const HTML_TABLE_ROW_CAP = 500

export type HtmlBlock =
  | { kind: 'heading'; level: number; text: string }
  | { kind: 'paragraph' | 'quote' | 'pre'; text: string }
  | { kind: 'item'; text: string; marker: string; depth: number }
  | { kind: 'table'; rows: { cells: string[]; header: boolean }[] }
  | { kind: 'rule' }

export type HtmlParse =
  | { ok: true; blocks: HtmlBlock[]; truncated: boolean }
  | { ok: false; error: string }

const HTML_ENTITIES: Record<string, string> = {
  amp: '&', lt: '<', gt: '>', quot: '"', apos: "'", nbsp: ' ', copy: '©', reg: '®',
  trade: '™', hellip: '…', mdash: '—', ndash: '–', lsquo: '‘', rsquo: '’',
  ldquo: '“', rdquo: '”', laquo: '«', raquo: '»', times: '×', divide: '÷',
  plusmn: '±', deg: '°', micro: 'µ', para: '¶', middot: '·', bull: '•',
  dagger: '†', permil: '‰', euro: '€', pound: '£', yen: '¥', cent: '¢',
  sect: '§', iexcl: '¡', iquest: '¿', szlig: 'ß', agrave: 'à', aacute: 'á',
  acirc: 'â', atilde: 'ã', auml: 'ä', aring: 'å', aelig: 'æ', ccedil: 'ç',
  egrave: 'è', eacute: 'é', ecirc: 'ê', euml: 'ë', igrave: 'ì', iacute: 'í',
  icirc: 'î', iuml: 'ï', ntilde: 'ñ', ograve: 'ò', oacute: 'ó', ocirc: 'ô',
  otilde: 'õ', ouml: 'ö', oslash: 'ø', ugrave: 'ù', uacute: 'ú', ucirc: 'û',
  uuml: 'ü', yacute: 'ý', yuml: 'ÿ', check: '✓', cross: '✗', star: '★',
  hearts: '♥', spades: '♠', clubs: '♣', diams: '♦', alpha: 'α', beta: 'β',
  gamma: 'γ', delta: 'δ', epsilon: 'ε', lambda: 'λ', mu: 'µ', pi: 'π',
  sigma: 'σ', tau: 'τ', phi: 'φ', omega: 'ω', infin: '∞', ne: '≠', le: '≤',
  ge: '≥', approx: '≈', minus: '−', lowast: '∗', radic: '√', prop: '∝',
  part: '∂', int: '∫', sum: '∑', prod: '∏', larr: '←', uarr: '↑', rarr: '→',
  darr: '↓', harr: '↔', spadesuit: '♠',
}

/** Decode entities in one pass, so `&amp;lt;` stays the text `&lt;`. Unknown names stay literal. */
function decodeEntities(text: string): string {
  return text.replace(/&(#x?[0-9a-fA-F]+|[a-zA-Z][a-zA-Z0-9]+);/g, (whole, body: string) => {
    if (body.startsWith('#')) {
      const code = body[1] === 'x' || body[1] === 'X'
        ? Number.parseInt(body.slice(2), 16)
        : Number.parseInt(body.slice(1), 10)
      return Number.isFinite(code) && code > 0 && code <= 0x10ffff ? String.fromCodePoint(code) : whole
    }
    return HTML_ENTITIES[body] ?? HTML_ENTITIES[body.toLowerCase()] ?? whole
  })
}

// Elements whose whole subtree is dropped: anything that can run, load, embed or
// restyle. Their text is never report content a reader needs.
const HTML_DROP = new Set([
  'script', 'style', 'iframe', 'object', 'applet', 'svg', 'math', 'canvas',
  'video', 'audio', 'template', 'select', 'textarea', 'map', 'frameset',
  'frame',
])
// Void elements with nothing to read. `img` is handled apart: its alt text stays.
const HTML_VOID = new Set([
  'input', 'link', 'meta', 'base', 'embed', 'source', 'track', 'area', 'col',
  'wbr', 'param', 'keygen', 'menuitem',
])
const HTML_BLOCKS = new Set([
  'p', 'div', 'section', 'article', 'main', 'header', 'footer', 'nav', 'aside',
  'figure', 'figcaption', 'address', 'details', 'summary', 'fieldset', 'legend',
  'form', 'dt', 'dd', 'caption',
])

/**
 * Parse an HTML file into inert text blocks. No attribute survives except an
 * image's alt text, links keep only their words, and script, style and embedded
 * content is dropped whole, so the preview cannot execute, fetch or navigate.
 * Malformed markup still yields its readable text; a file with none fails with
 * a named reason instead of a blank pane.
 */
export function parseHtmlPreview(source: string): HtmlParse {
  const blocks: HtmlBlock[] = []
  let truncated = false
  const push = (block: HtmlBlock) => {
    if (blocks.length >= HTML_BLOCK_CAP) { truncated = true; return }
    blocks.push(block)
  }

  let title = ''
  let inTitle = false
  const dropStack: string[] = []
  let quoteDepth = 0
  const lists: { ordered: boolean; count: number }[] = []
  // The block being collected. `pre` keeps its whitespace; the rest collapses it.
  let current: { kind: 'heading' | 'paragraph' | 'quote' | 'pre' | 'item'; level: number; marker: string; depth: number; text: string } | null = null
  // A table being collected; it becomes one block when it closes.
  let table: { rows: { cells: string[]; header: boolean }[]; caption: string } | null = null
  let row: { cells: string[]; header: boolean } | null = null
  let cell: string | null = null
  let cellHeader = false

  const flush = () => {
    if (!current) return
    const text = current.kind === 'pre'
      ? current.text.replace(/^\n+|\n+$/g, '')
      : current.text.replace(/\s+/g, ' ').trim()
    const done = current
    current = null
    if (!text) return
    if (done.kind === 'heading') push({ kind: 'heading', level: done.level, text })
    else if (done.kind === 'item') push({ kind: 'item', text, marker: done.marker, depth: done.depth })
    else push({ kind: done.kind, text })
  }
  const flushTable = () => {
    if (!table) return
    const done = table
    table = null
    row = null
    cell = null
    if (done.caption) push({ kind: 'paragraph', text: done.caption })
    if (done.rows.length) push({ kind: 'table', rows: done.rows })
  }
  const startBlock = (kind: 'heading' | 'paragraph' | 'quote' | 'pre' | 'item', level = 0, marker = '', depth = 0) => {
    flush()
    current = { kind, level, marker, depth, text: '' }
  }
  const inPre = () => current?.kind === 'pre'
  const addText = (raw: string) => {
    const text = decodeEntities(raw)
    if (inTitle) { title += text; return }
    if (cell !== null) { cell += text; return }
    if (!current) {
      if (!text.trim()) return
      startBlock(quoteDepth ? 'quote' : 'paragraph')
    }
    current!.text += text
  }

  let at = 0
  while (at < source.length) {
    const open = source.indexOf('<', at)
    if (open === -1) {
      if (!dropStack.length) addText(source.slice(at))
      break
    }
    if (open > at && !dropStack.length) addText(source.slice(at, open))
    // Comments, doctypes and processing instructions carry no readable text.
    if (source.startsWith('<!--', open)) {
      const end = source.indexOf('-->', open + 4)
      at = end === -1 ? source.length : end + 3
      continue
    }
    if (source.startsWith('<![CDATA[', open)) {
      const end = source.indexOf(']]>', open + 9)
      if (!dropStack.length) addText(source.slice(open + 9, end === -1 ? source.length : end))
      at = end === -1 ? source.length : end + 3
      continue
    }
    // One tag, respecting quoted attribute values that may hold a `>`.
    let end = open + 1, quote = ''
    while (end < source.length) {
      const ch = source[end]!
      if (quote) { if (ch === quote) quote = '' }
      else if (ch === '"' || ch === "'") quote = ch
      else if (ch === '>') break
      end++
    }
    if (end >= source.length) {
      // An unterminated tag is text the author wrote, not markup to obey.
      if (!dropStack.length) addText(source.slice(open))
      break
    }
    const inside = source.slice(open + 1, end)
    at = end + 1
    const match = /^(\/?)\s*([a-zA-Z][a-zA-Z0-9-]*)/.exec(inside)
    if (!match) continue
    const closing = match[1] === '/'
    const tag = match[2]!.toLowerCase()
    const selfClosing = /\/\s*$/.test(inside)

    if (dropStack.length) {
      if (!closing && tag === dropStack[dropStack.length - 1] && !selfClosing) dropStack.push(tag)
      else if (closing && tag === dropStack[dropStack.length - 1]) dropStack.pop()
      continue
    }
    if (tag === 'title') { inTitle = !closing; continue }
    // Head content is metadata: title is read above, the rest is dropped or void.
    if (tag === 'head' || tag === 'body' || tag === 'html') { flush(); continue }
    if (HTML_DROP.has(tag) || HTML_VOID.has(tag)) {
      if (!closing && HTML_DROP.has(tag) && !selfClosing) dropStack.push(tag)
      continue
    }
    if (tag === 'img') {
      if (closing) continue
      const alt = /\balt\s*=\s*(?:"([^"]*)"|'([^']*)'|([^\s>]+))/i.exec(inside)
      const label = decodeEntities(alt?.[1] ?? alt?.[2] ?? alt?.[3] ?? '').replace(/\s+/g, ' ').trim()
      addText(label ? ` [Image: ${label}] ` : ' [Image] ')
      continue
    }
    if (tag === 'br') { addText(inPre() ? '\n' : ' '); continue }
    if (tag === 'hr') { flush(); flushTable(); push({ kind: 'rule' }); continue }
    if (tag === 'blockquote') {
      flush()
      quoteDepth = closing ? Math.max(0, quoteDepth - 1) : quoteDepth + 1
      continue
    }
    if (tag === 'ul' || tag === 'ol') {
      flush()
      if (closing) lists.pop()
      else lists.push({ ordered: tag === 'ol', count: 0 })
      continue
    }
    if (tag === 'li') {
      if (closing) { flush(); continue }
      const list = lists[lists.length - 1]
      const marker = list?.ordered ? `${++list.count}.` : '•'
      startBlock('item', 0, marker, Math.max(0, lists.length - 1))
      continue
    }
    if (tag === 'table') {
      flush()
      if (closing) flushTable()
      else { flushTable(); table = { rows: [], caption: '' } }
      continue
    }
    if (table && (tag === 'tr' || tag === 'td' || tag === 'th' || tag === 'caption')) {
      if (tag === 'tr') {
        if (row && row.cells.length && table.rows.length < HTML_TABLE_ROW_CAP) table.rows.push(row)
        else if (row && row.cells.length) truncated = true
        row = closing ? null : { cells: [], header: false }
        cell = null
      } else if (tag === 'caption') {
        if (closing) {
          if (cell !== null) table.caption = cell.replace(/\s+/g, ' ').trim()
          cell = null
        } else cell = ''
      } else if (closing) {
        if (cell !== null && row) {
          if (row.cells.length < TABLE_COLUMN_CAP) row.cells.push(cell.replace(/\s+/g, ' ').trim())
          if (cellHeader) row.header = true
        }
        cell = null
      } else {
        if (!row) row = { cells: [], header: false }
        cell = ''
        cellHeader = tag === 'th'
      }
      continue
    }
    if (/^h[1-6]$/.test(tag)) {
      if (closing) flush()
      else startBlock('heading', Number(tag[1]))
      continue
    }
    if (tag === 'pre') {
      if (closing) flush()
      else startBlock('pre')
      continue
    }
    if (HTML_BLOCKS.has(tag)) {
      if (closing) flush()
      else startBlock(quoteDepth ? 'quote' : 'paragraph')
      continue
    }
    // Inline tags (links, emphasis, code, spans) keep only their words. A link's
    // address is an attribute, and attributes never survive, so nothing here
    // can navigate or fetch.
  }
  flush()
  flushTable()

  const cleanTitle = title.replace(/\s+/g, ' ').trim()
  if (cleanTitle && !blocks.some((block) => block.kind === 'heading' && block.level === 1)) {
    blocks.unshift({ kind: 'heading', level: 1, text: cleanTitle })
    if (blocks.length > HTML_BLOCK_CAP) { blocks.length = HTML_BLOCK_CAP; truncated = true }
  }
  if (!blocks.length) {
    return { ok: false, error: 'No readable text was found in this HTML. Switch to Source to read it.' }
  }
  return { ok: true, blocks, truncated }
}

/** Paragraphs drawn at once; the rest stays in Source and the footer says so. */
export const RTF_PARAGRAPH_CAP = 2_000
/** Characters kept across all paragraphs, so a dense file stays bounded. */
const RTF_CHAR_CAP = 500_000
/** Group nesting past this is treated as malformed and its text is dropped. */
const RTF_DEPTH_CAP = 256

export interface RtfRun {
  text: string
  bold?: true
  italic?: true
  underline?: true
  strike?: true
  /** Superscript or subscript, drawn smaller. */
  small?: true
}

export type RtfParse =
  | { ok: true; paragraphs: RtfRun[][]; truncated: boolean }
  | { ok: false; error: string }

// Destinations whose whole group is dropped: fonts, styles, metadata, pictures
// and embedded objects. Their bytes are never document text, and an embedded
// object must never run or load because a file was previewed.
const RTF_SKIP = new Set([
  'fonttbl', 'colortbl', 'stylesheet', 'info', 'pict', 'object', 'objdata',
  'header', 'headerl', 'headerr', 'headerf', 'footer', 'footerl', 'footerr',
  'footerf', 'footnote', 'annotation', 'listtable', 'listoverridetable',
  'rsidtbl', 'generator', 'themedata', 'colorschememapping', 'latentstyles',
  'datastore', 'xmlnstbl', 'filetbl', 'revtbl', 'fldinst', 'datafield',
  'nonesttables', 'wgrffmtfilter', 'mmathPr', 'do', 'background', 'shpinst',
  'shptxt', 'bkmkstart', 'bkmkend', 'panose', 'falt', 'fname',
])

// Control symbols and words that stand for one character of text.
const RTF_CHARS: Record<string, string> = {
  '~': '\u00a0', '-': '\u00ad', '_': '\u2011', 'bullet': '\u2022',
  'emdash': '\u2014', 'endash': '\u2013', 'lquote': '\u2018', 'rquote': '\u2019',
  'ldblquote': '\u201c', 'rdblquote': '\u201d', 'tab': '\t', 'line': '\n',
  'zwbo': '\u200b', 'zwnbo': '\u2060', 'zwj': '\u200d', 'zwnj': '\u200c',
}

interface RtfState {
  bold: boolean
  italic: boolean
  underline: boolean
  strike: boolean
  small: boolean
  vanish: boolean
  uc: number
}

const RTF_CODEPAGES: Record<number, string> = {
  874: 'windows-874', 932: 'shift_jis', 936: 'gbk', 949: 'euc-kr',
  950: 'big5', 1250: 'windows-1250', 1251: 'windows-1251',
  1252: 'windows-1252', 1253: 'windows-1253', 1254: 'windows-1254',
  1255: 'windows-1255', 1256: 'windows-1256', 1257: 'windows-1257',
  1258: 'windows-1258', 10000: 'macintosh', 20866: 'koi8-r',
  28591: 'iso-8859-1', 28592: 'iso-8859-2', 28595: 'iso-8859-5',
  28597: 'iso-8859-7', 28599: 'iso-8859-9', 50220: 'iso-2022-jp',
  65001: 'utf-8',
}

/**
 * Parse an RTF file into inert paragraphs of styled runs. Only text and basic
 * character styling survive: pictures, embedded objects, field instructions
 * and metadata destinations are dropped whole, links keep only their words,
 * and hidden text stays hidden, so previewing cannot execute or fetch.
 * Malformed input still yields its readable text; a file with none fails
 * with a named reason instead of a blank pane.
 */
export function parseRtfPreview(source: string): RtfParse {
  if (!/^\s*\{\\rtf/.test(source)) {
    return { ok: false, error: 'This file is not RTF. Switch to Source to read it.' }
  }
  const paragraphs: RtfRun[][] = []
  let current: RtfRun[] = []
  let truncated = false
  let chars = 0
  let codepage = 1252
  let hexBytes: number[] = []
  // Fallback characters still to skip after a \u escape.
  let skipFallback = 0

  const base: RtfState = { bold: false, italic: false, underline: false, strike: false, small: false, vanish: false, uc: 1 }
  interface Frame { state: RtfState; skip: boolean; fresh: boolean }
  const stack: Frame[] = [{ state: { ...base }, skip: false, fresh: false }]
  const frame = () => stack[stack.length - 1]!

  const endParagraph = () => {
    flushHex()
    // Leading blanks are file layout, not indent: every paragraph starts at the same left edge.
    while (current.length && !current[0]!.text.replace(/^[ \t]+/, '')) current.shift()
    if (current.length) current[0]!.text = current[0]!.text.replace(/^[ \t]+/, '')
    if (current.some((run) => run.text.trim() || /[\u200b\u2060]/.test(run.text))) {
      if (paragraphs.length >= RTF_PARAGRAPH_CAP) truncated = true
      else paragraphs.push(current)
    }
    current = []
  }
  const addText = (text: string) => {
    if (!text || frame().skip || frame().state.vanish) return
    if (chars >= RTF_CHAR_CAP) { truncated = true; return }
    const kept = text.slice(0, RTF_CHAR_CAP - chars)
    if (kept.length < text.length) truncated = true
    chars += kept.length
    const s = frame().state
    const run: RtfRun = {
      text: kept,
      ...(s.bold ? { bold: true as const } : {}),
      ...(s.italic ? { italic: true as const } : {}),
      ...(s.underline ? { underline: true as const } : {}),
      ...(s.strike ? { strike: true as const } : {}),
      ...(s.small ? { small: true as const } : {}),
    }
    const last = current[current.length - 1]
    if (last && last.bold === run.bold && last.italic === run.italic
      && last.underline === run.underline && last.strike === run.strike
      && last.small === run.small) last.text += kept
    else current.push(run)
  }
  function flushHex() {
    if (!hexBytes.length) return
    const bytes = new Uint8Array(hexBytes)
    hexBytes = []
    let text: string
    try {
      text = new TextDecoder(RTF_CODEPAGES[codepage] ?? 'windows-1252').decode(bytes)
    } catch {
      text = Array.from(bytes, (byte) => String.fromCharCode(byte)).join('')
    }
    addText(text)
  }

  let at = 0
  while (at < source.length) {
    const ch = source[at]!
    if (ch === '{') {
      flushHex()
      const parent = frame()
      stack.push({
        state: { ...parent.state },
        skip: parent.skip || stack.length > RTF_DEPTH_CAP,
        fresh: true,
      })
      at++
      continue
    }
    if (ch === '}') {
      flushHex()
      if (stack.length > 1) stack.pop()
      at++
      continue
    }
    if (ch === '\r' || ch === '\n') { at++; continue }
    if (ch !== '\\') {
      // Plain text up to the next control, brace or line break.
      let end = at
      while (end < source.length && !'{}\\'.includes(source[end]!) && source[end] !== '\r' && source[end] !== '\n') end++
      let text = source.slice(at, end)
      at = end
      frame().fresh = false
      if (skipFallback > 0) {
        const skipped = Math.min(skipFallback, text.length)
        skipFallback -= skipped
        text = text.slice(skipped)
      }
      flushHex()
      addText(text)
      continue
    }
    // A control word or symbol.
    const next = source[at + 1] ?? ''
    if (next === "'") {
      const hex = source.slice(at + 2, at + 4)
      at += 4
      frame().fresh = false
      if (skipFallback > 0) { skipFallback--; continue }
      if (/^[0-9a-fA-F]{2}$/.test(hex)) hexBytes.push(Number.parseInt(hex, 16))
      continue
    }
    if (!/[a-zA-Z]/.test(next)) {
      at += 2
      const wasFresh = frame().fresh
      frame().fresh = false
      flushHex()
      if (next === '*') {
        // An ignorable destination: drop the whole group unless it is known.
        if (wasFresh) frame().skip = true
      } else if (next === '{' || next === '}' || next === '\\') addText(next)
      else if (next === '\r' || next === '\n') { if (!frame().skip) endParagraph() }
      else if (RTF_CHARS[next]) addText(RTF_CHARS[next]!)
      continue
    }
    let end = at + 1
    while (end < source.length && /[a-zA-Z]/.test(source[end]!)) end++
    const word = source.slice(at + 1, end)
    let arg: number | null = null
    const argMatch = /^-?\d+/.exec(source.slice(end, end + 12))
    if (argMatch) { arg = Number(argMatch[0]); end += argMatch[0].length }
    if (source[end] === ' ') end++
    at = end
    const wasFresh = frame().fresh
    frame().fresh = false
    if (wasFresh && RTF_SKIP.has(word)) { frame().skip = true; continue }
    if (frame().skip) continue
    if (word === 'bin') {
      // Raw bytes follow; they are never text.
      flushHex()
      at += Math.max(0, arg ?? 0)
      continue
    }
    flushHex()
    const state = frame().state
    switch (word) {
      case 'par': case 'sect': case 'page': case 'row': endParagraph(); break
      case 'cell': addText('\t'); break
      case 'b': state.bold = arg !== 0; break
      case 'i': state.italic = arg !== 0; break
      case 'ul': state.underline = arg !== 0; break
      case 'ulnone': state.underline = false; break
      case 'strike': state.strike = arg !== 0; break
      case 'super': case 'sub': state.small = true; break
      case 'nosupersub': state.small = false; break
      case 'v': state.vanish = arg !== 0; break
      case 'plain': Object.assign(state, { ...base, uc: state.uc }); break
      case 'uc': state.uc = Math.max(0, arg ?? 1); break
      case 'ansicpg': if (arg) codepage = arg; break
      case 'u': {
        if (arg === null) break
        const code = arg < 0 ? arg + 65536 : arg
        if (code > 0 && code <= 0xffff) addText(String.fromCharCode(code))
        skipFallback = state.uc
        break
      }
      default: if (RTF_CHARS[word]) addText(RTF_CHARS[word]!)
    }
  }
  endParagraph()
  if (!paragraphs.length) {
    return { ok: false, error: 'No readable text was found in this RTF. Switch to Source to read it.' }
  }
  return { ok: true, paragraphs, truncated }
}
