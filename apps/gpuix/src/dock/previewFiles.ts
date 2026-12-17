// Read-only file previews beyond Markdown (#48): delimited tables and SVG artwork.
// Table parsing is pure text work with hard bounds, so a malformed or huge file fails
// with a named limit instead of a blank pane. SVG goes through the same whitelist
// rebuild as transcript fences (`svgFence.ts`): scripts, event handlers, links and
// external references never reach the renderer, so previewing cannot execute or fetch.
import { renderSvgFence, type SvgFenceResult } from '../../../../packages/koko-client/src/svgFence.ts'

export type PreviewKind = 'markdown' | 'table' | 'svg'

/** The preview a file path opens with, or null when it opens as source. */
export function previewKind(path: string): PreviewKind | null {
  if (/\.(md|mdx|markdown)$/i.test(path)) return 'markdown'
  if (/\.(csv|tsv)$/i.test(path)) return 'table'
  if (/\.svg$/i.test(path)) return 'svg'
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
