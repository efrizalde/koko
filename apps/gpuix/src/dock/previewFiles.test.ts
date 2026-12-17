import { expect, test } from 'bun:test'
import { parseTable, previewKind, sanitizeSvgFile, selectedCellsTsv, sortTableRows, TABLE_COLUMN_CAP } from './previewFiles.ts'

const table = (source: string, path = 'data.csv') => {
  const result = parseTable(source, path)
  if (!result.ok) throw new Error(result.error)
  return result.table
}

test('preview kinds cover Markdown, tables and SVG only', () => {
  expect(previewKind('README.md')).toBe('markdown')
  expect(previewKind('report.CSV')).toBe('table')
  expect(previewKind('report.tsv')).toBe('table')
  expect(previewKind('logo.svg')).toBe('svg')
  expect(previewKind('report.pdf')).toBeNull()
  expect(previewKind('data.csv.bak')).toBeNull()
})

test('CSV parsing keeps quoted delimiters, quotes and newlines', () => {
  const parsed = table('\uFEFFname,note,count\r\n"Ada, A.","said ""hi""\nthen left",3\r\nBo,,10\n')
  expect(parsed.header).toEqual(['name', 'note', 'count'])
  expect(parsed.rows).toEqual([['Ada, A.', 'said "hi"\nthen left', '3'], ['Bo', '', '10']])
  expect(parsed.columns).toBe(3)
  expect(parsed.droppedRows).toBe(0)
})

test('TSV parsing splits on tabs and pads ragged rows', () => {
  const parsed = table('a\tb\n1\n2\t3\t4\n', 'data.tsv')
  expect(parsed.header).toEqual(['a', 'b', 'Column 3'])
  expect(parsed.rows).toEqual([['1', '', ''], ['2', '3', '4']])
})

test('malformed and empty tables fail with a named reason', () => {
  expect(parseTable('', 'data.csv')).toEqual({ ok: false, error: 'This table is empty. Switch to Raw to see the file.' })
  const broken = parseTable('a,b\n"never closes,2\n', 'data.csv')
  expect(broken.ok).toBe(false)
  if (!broken.ok) expect(broken.error).toContain('quoted field never closes')
})

test('wide tables draw a bounded column set and say how wide the file is', () => {
  const head = Array.from({ length: TABLE_COLUMN_CAP + 5 }, (_, i) => `c${i}`).join(',')
  const parsed = table(`${head}\n${head}\n`)
  expect(parsed.header).toHaveLength(TABLE_COLUMN_CAP)
  expect(parsed.columns).toBe(TABLE_COLUMN_CAP + 5)
})

test('sorting is numeric where it can be, stable, and keeps empties last', () => {
  const rows = [['10', 'b'], ['2', 'a'], ['', 'c'], ['2', 'd'], ['-1', 'e']]
  expect(sortTableRows(rows, 0, 'asc').map((r) => r[1])).toEqual(['e', 'a', 'd', 'b', 'c'])
  expect(sortTableRows(rows, 0, 'desc').map((r) => r[1])).toEqual(['b', 'a', 'd', 'e', 'c'])
  expect(sortTableRows([['item10'], ['item2']], 0, 'asc')).toEqual([['item2'], ['item10']])
})

test('a cell selection copies as tab-separated text, whichever corner it started in', () => {
  const rows = [['Ada', '3', 'x'], ['Bo', '10', 'y'], ['Cy', '2', 'z']]
  expect(selectedCellsTsv(rows, { anchorRow: 0, anchorColumn: 0, focusRow: 1, focusColumn: 1 })).toBe('Ada\t3\nBo\t10')
  expect(selectedCellsTsv(rows, { anchorRow: 2, anchorColumn: 2, focusRow: 1, focusColumn: 1 })).toBe('10\ty\n2\tz')
  expect(selectedCellsTsv(rows, { anchorRow: 1, anchorColumn: 0, focusRow: 1, focusColumn: 0 })).toBe('Bo')
})

test('copied cells keep their spelling, flatten tabs and breaks, and guard formulas', () => {
  const rows = [['**bold**', 'a\tb\nc'], ['=SUM(A1:A2)', '-5'], ['-2+3', ' @handle']]
  expect(selectedCellsTsv(rows, { anchorRow: 0, anchorColumn: 0, focusRow: 2, focusColumn: 1 }))
    .toBe("**bold**\ta b c\n'=SUM(A1:A2)\t-5\n'-2+3\t' @handle")
})

test('hostile SVG previews as an inert picture: no script, handler or external reference survives', () => {
  const hostile = `<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 100 60" onload="alert(1)">
    <script>alert('x')</script>
    <image href="https://example.invalid/track.png" width="100" height="60"/>
    <a href="https://example.invalid/"><rect width="100" height="60" fill="#336699" onclick="alert(2)"/></a>
    <foreignObject width="100" height="60"><div xmlns="http://www.w3.org/1999/xhtml">hi</div></foreignObject>
  </svg>`
  const result = sanitizeSvgFile(hostile, false, '#111111')
  expect(result.kind).toBe('picture')
  if (result.kind !== 'picture') return
  expect(result.picture.svg).toContain('<rect')
  expect(result.picture.svg).not.toContain('script')
  expect(result.picture.svg).not.toContain('alert')
  expect(result.picture.svg).not.toContain('example.invalid')
  expect(result.picture.svg).not.toContain('onload')
  expect(result.picture.svg).not.toContain('onclick')
  expect(result.picture.svg).not.toContain('foreignObject')
  expect(result.picture.width).toBe(100)
  expect(result.picture.height).toBe(60)
})

test('invalid and oversized SVG stay source with a reason', () => {
  expect(sanitizeSvgFile('<svg><rect></svg>', false, '#111')).toEqual({ kind: 'source', reason: 'invalid' })
  const big = `<svg viewBox="0 0 9 9"><!--${'x'.repeat(200_000)}--><rect width="9" height="9"/></svg>`
  expect(sanitizeSvgFile(big, false, '#111')).toEqual({ kind: 'source', reason: 'oversized' })
})
