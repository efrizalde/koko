import { expect, test } from 'bun:test'
import { binaryFileNote, breakablePath, HTML_BLOCK_CAP, middleTruncateName, opensOutsideOnOpen, parseHtmlPreview, parseRtfPreview, parseTable, previewKind, RTF_PARAGRAPH_CAP, sanitizeSvgFile, selectedCellsTsv, sortTableRows, TABLE_COLUMN_CAP } from './previewFiles.ts'

const table = (source: string, path = 'data.csv') => {
  const result = parseTable(source, path)
  if (!result.ok) throw new Error(result.error)
  return result.table
}

test('preview kinds cover Markdown, tables, SVG, HTML and RTF only', () => {
  expect(previewKind('README.md')).toBe('markdown')
  expect(previewKind('report.CSV')).toBe('table')
  expect(previewKind('report.tsv')).toBe('table')
  expect(previewKind('logo.svg')).toBe('svg')
  expect(previewKind('report.html')).toBe('html')
  expect(previewKind('report.htm')).toBe('html')
  expect(previewKind('notes.RTF')).toBe('rtf')
  expect(previewKind('report.pdf')).toBeNull()
  expect(previewKind('data.csv.bak')).toBeNull()
})

test('archives and office documents never open outside Koko on their own', () => {
  for (const path of ['bundle.zip', 'src.tar.gz', 'notes.DOCX', 'book.xlsm', 'deck.pptx', 'sheet.ods',
    'book.xlsb', 'template.xltm', 'letter.dotm', 'theme.potm', 'show.ppsx', 'show.PPSM',
    'data.gz', 'data.bz2', 'data.xz', 'data.zst', 'app.jar', 'app.war', 'app.ear', 'book.epub', 'setup.dmg', 'image.iso']) {
    expect(opensOutsideOnOpen(path)).toBe(false)
  }
  for (const path of ['report.pdf', 'clip.mp4', 'photo.png', 'data.csv']) {
    expect(opensOutsideOnOpen(path)).toBe(true)
  }
})

test('a binary file names its kind and size instead of a bare placeholder', () => {
  expect(binaryFileNote('bundle.zip', 1536)).toEqual({
    title: 'Archive file',
    body: '1.5 KB. Koko could not list this archive, and nothing in this file has been unpacked.',
  })
  expect(binaryFileNote('app.jar', 42).body).toContain('could not list this archive')
  for (const path of ['src.tar', 'bundle.7z', 'bundle.rar', 'setup.dmg', 'image.iso', 'book.epub']) {
    expect(binaryFileNote(path, 42).body).toContain('does not preview archives yet')
  }
  expect(binaryFileNote('book.xlsx', 2 * 1024 * 1024).title).toBe('Office document')
  expect(binaryFileNote('book.xlsx', 2 * 1024 * 1024).body).toContain('2 MB')
  expect(binaryFileNote('blob.bin', 42)).toEqual({ title: 'Binary file', body: 'Open this file in your editor to view it.' })
  expect(binaryFileNote('book.epub', 42).title).toBe('Archive file')
  expect(binaryFileNote('bundle.zip', 1023 * 1024).body).toContain('1023 KB')
  expect(binaryFileNote('bundle.zip', 1024 * 1024 - 1).body).toContain('1 MB.')
  expect(binaryFileNote('bundle.zip', 1024 * 1024 * 1024 - 1).body).toContain('1 GB.')
  expect(binaryFileNote('book.xlsb', 42).title).toBe('Office document')
  expect(binaryFileNote('bundle.zip', 3 * 1024 ** 4).body).toContain('3 TB.')
})

test('a long entry name truncates from the middle, keeping its file name and extension', () => {
  const path = 'documentation/user-guide/advanced-configuration/workspaces-and-folders/deeply-nested-entry-name-for-truncation-check.md'
  const cut = middleTruncateName(path, 72)
  expect([...cut]).toHaveLength(72)
  expect(cut.startsWith('documentation/user')).toBe(true)
  expect(cut.endsWith('deeply-nested-entry-name-for-truncation-check.md')).toBe(true)
  const single = middleTruncateName('a-very-long-single-file-name-without-any-directory-separators-that-keeps-going-past-the-pane-edge-for-the-tooltip-check.txt', 72)
  expect([...single]).toHaveLength(72)
  expect(single.endsWith('tooltip-check.txt')).toBe(true)
  expect(middleTruncateName('short.txt', 72)).toBe('short.txt')
  expect(breakablePath('a/b-c')).toBe('a/\u200bb-\u200bc')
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

const html = (source: string) => {
  const result = parseHtmlPreview(source)
  if (!result.ok) throw new Error(result.error)
  return result
}

test('HTML reports preview as readable blocks with a title, lists and a table', () => {
  const parsed = html(`<!doctype html><html><head><title>Weekly report</title><style>body{color:red}</style></head>
    <body><p>Sales &amp; costs rose 5%.</p><h2>Notes</h2>
    <ul><li>First<li>Second <strong>point</strong></ul>
    <ol><li>Alpha</li><li>Beta</li></ol>
    <blockquote><p>Quoted words</p></blockquote>
    <pre>line one\n  indented</pre>
    <table><caption>Totals</caption><tr><th>Month</th><th>Total</th></tr><tr><td>May</td><td>10</td></tr></table>
    </body></html>`)
  expect(parsed.truncated).toBe(false)
  expect(parsed.blocks).toEqual([
    { kind: 'heading', level: 1, text: 'Weekly report' },
    { kind: 'paragraph', text: 'Sales & costs rose 5%.' },
    { kind: 'heading', level: 2, text: 'Notes' },
    { kind: 'item', text: 'First', marker: '•', depth: 0 },
    { kind: 'item', text: 'Second point', marker: '•', depth: 0 },
    { kind: 'item', text: 'Alpha', marker: '1.', depth: 0 },
    { kind: 'item', text: 'Beta', marker: '2.', depth: 0 },
    { kind: 'quote', text: 'Quoted words' },
    { kind: 'pre', text: 'line one\n  indented' },
    { kind: 'paragraph', text: 'Totals' },
    { kind: 'table', rows: [
      { cells: ['Month', 'Total'], header: true },
      { cells: ['May', '10'], header: false },
    ] },
  ])
})

test('hostile HTML previews inert: no script, handler, embed or external reference survives', () => {
  const hostile = `<html><head><title>Report</title>
    <meta http-equiv="refresh" content="0;url=https://example.invalid/">
    <base href="https://example.invalid/">
    <link rel="stylesheet" href="https://example.invalid/x.css">
    <style>@import "https://example.invalid/x.css";</style>
    <script>alert('head')</script></head><body onload="alert(1)">
    <h1>Safe heading</h1>
    <p onclick="alert(2)">Read <a href="javascript:alert(3)">this link</a> and
    <a href="https://example.invalid/track">that one</a>.</p>
    <img src="https://example.invalid/track.png" onerror="alert(4)" alt="sales chart">
    <iframe src="https://example.invalid/frame"></iframe>
    <object data="https://example.invalid/x.swf"></object>
    <form action="https://example.invalid/post"><input name="secret" value="hunter2"></form>
    <svg><script>alert(5)</script><text>vector words</text></svg>
    <script>alert('body')</script>
    <p>Last words.</p></body></html>`
  const parsed = html(hostile)
  const text = JSON.stringify(parsed.blocks)
  expect(text).toContain('Safe heading')
  expect(text).toContain('Read this link and that one.')
  expect(text).toContain('[Image: sales chart]')
  expect(text).toContain('Last words.')
  expect(text).not.toContain('alert')
  expect(text).not.toContain('example.invalid')
  expect(text).not.toContain('javascript:')
  expect(text).not.toContain('onerror')
  expect(text).not.toContain('hunter2')
  expect(text).not.toContain('vector words')
})

test('malformed and empty HTML fail or degrade with a named reason, never a blank pane', () => {
  expect(parseHtmlPreview('<script>alert(1)</script>')).toEqual({
    ok: false,
    error: 'No readable text was found in this HTML. Switch to Source to read it.',
  })
  expect(parseHtmlPreview('')).toEqual({
    ok: false,
    error: 'No readable text was found in this HTML. Switch to Source to read it.',
  })
  // Unclosed tags still yield their words; an unclosed script yields nothing after it.
  expect(html('<h1>Open heading<p>Open paragraph').blocks).toEqual([
    { kind: 'heading', level: 1, text: 'Open heading' },
    { kind: 'paragraph', text: 'Open paragraph' },
  ])
  expect(html('<p>Before</p><script>alert(1)<p>After</p>').blocks).toEqual([
    { kind: 'paragraph', text: 'Before' },
  ])
})

test('HTML entities decode once and unknown names stay literal', () => {
  expect(html('<p>Fish &amp;lt; Chips &#8212; 5 &lt; 6 &unknown;</p>').blocks).toEqual([
    { kind: 'paragraph', text: 'Fish &lt; Chips — 5 < 6 &unknown;' },
  ])
})

test('huge HTML previews a bounded block set and says it truncated', () => {
  const parsed = html('<p>row</p>'.repeat(HTML_BLOCK_CAP + 5))
  expect(parsed.blocks).toHaveLength(HTML_BLOCK_CAP)
  expect(parsed.truncated).toBe(true)
})

test('RTF previews as paragraphs with basic character styling', () => {
  const parsed = parseRtfPreview('{\\rtf1\\ansi   Hello \\b bold\\b0 plain.\\par   Second \\i line\\i0.}')
  expect(parsed).toEqual({
    ok: true,
    truncated: false,
    paragraphs: [
      [{ text: 'Hello ' }, { text: 'bold', bold: true }, { text: 'plain.' }],
      [{ text: 'Second ' }, { text: 'line', italic: true }, { text: '.' }],
    ],
  })
})

test('hostile RTF previews inert: pictures, objects, field instructions and hidden text never survive', () => {
  const parsed = parseRtfPreview(
    '{\\rtf1 {\\*\\generator Evil} {\\pict\\pngblip 89504e47} {\\object\\objemb{\\*\\objdata 0102}}'
    + ' {\\field{\\*\\fldinst HYPERLINK "https://example.com"}{\\fldrslt Link text}} \\v hidden\\v0 shown.\\par}',
  )
  expect(parsed.ok).toBe(true)
  if (!parsed.ok) return
  const text = parsed.paragraphs.flat().map((run) => run.text).join('')
  expect(text).toContain('Link text')
  expect(text).toContain('shown.')
  expect(text).not.toContain('Evil')
  expect(text).not.toContain('89504e47')
  expect(text).not.toContain('example.com')
  expect(text).not.toContain('hidden')
})

test('RTF keeps zero-width breaks, unicode escapes and the document code page', () => {
  const parsed = parseRtfPreview("{\\rtf1\\ansi\\ansicpg1251 \\'cf\\'f0\\'e8\\'e2\\'e5\\'f2 \\u8212? a\\zwbo b\\zwnbo c\\par}")
  expect(parsed.ok).toBe(true)
  if (!parsed.ok) return
  const text = parsed.paragraphs.flat().map((run) => run.text).join('')
  expect(text).toContain('\u041f\u0440\u0438\u0432\u0435\u0442')
  expect(text).toContain('\u2014')
  expect(text).toContain('a\u200bb\u2060c')
})

test('malformed RTF fails or degrades with a named reason, never a blank pane', () => {
  expect(parseRtfPreview('plain text')).toEqual({ ok: false, error: 'This file is not RTF. Switch to Source to read it.' })
  const empty = parseRtfPreview('{\\rtf1\\ansi}')
  expect(empty.ok).toBe(false)
  if (!empty.ok) expect(empty.error).toContain('No readable text')
  const unbalanced = parseRtfPreview('{\\rtf1 Hello \\b bold')
  expect(unbalanced.ok).toBe(true)
  if (unbalanced.ok) expect(unbalanced.paragraphs.flat().map((run) => run.text).join('')).toBe('Hello bold')
})

test('huge RTF previews a bounded paragraph set and says it truncated', () => {
  const parsed = parseRtfPreview(`{\\rtf1 ${'word\\par '.repeat(RTF_PARAGRAPH_CAP + 5)}}`)
  expect(parsed.ok).toBe(true)
  if (!parsed.ok) return
  expect(parsed.paragraphs).toHaveLength(RTF_PARAGRAPH_CAP)
  expect(parsed.truncated).toBe(true)
})
