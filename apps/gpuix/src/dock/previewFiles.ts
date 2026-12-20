// Read-only file previews beyond Markdown (#48): delimited tables, SVG artwork
// and HTML reports. Table and HTML parsing is pure text work with hard bounds, so
// a malformed or huge file fails with a named limit instead of a blank pane. SVG
// goes through the same whitelist rebuild as transcript fences (`svgFence.ts`):
// scripts, event handlers, links and external references never reach the renderer,
// so previewing cannot execute or fetch. HTML is rebuilt the same way: only text
// blocks survive, every attribute is dropped, so a report cannot run a script,
// load a resource or navigate away from the file.
import { renderSvgFence, type SvgFenceResult } from '../../../../packages/koko-client/src/svgFence.ts'

export type PreviewKind = 'markdown' | 'table' | 'svg' | 'html'

/** The preview a file path opens with, or null when it opens as source. */
export function previewKind(path: string): PreviewKind | null {
  if (/\.(md|mdx|markdown)$/i.test(path)) return 'markdown'
  if (/\.(csv|tsv)$/i.test(path)) return 'table'
  if (/\.svg$/i.test(path)) return 'svg'
  if (/\.html?$/i.test(path)) return 'html'
  return null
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
