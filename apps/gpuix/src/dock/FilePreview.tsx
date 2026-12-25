// Read-only previews for table, SVG, HTML and RTF files (#48), beside the Markdown preview.
// A table sorts by its header and pages its rows, so a large dataset stays bounded;
// the Raw switch in the file header returns to the editor. Cells select as a
// rectangle (click, drag, Shift+click, arrows) and Ctrl/Cmd+C copies them as
// tab-separated text through the native clipboard chain (`writeClipboardText`:
// addon, in-process Windows, then the platform tool), so no secure-context
// clipboard API is involved; a failed copy says so inline with a retry. An SVG draws only the
// sanitized picture (`previewFiles.ts` over the transcript whitelist), at its own
// size until it outgrows the pane; anything undrawable names why and points at Source.
import { useEffect, useMemo, useRef, useState } from 'react'
import { useGpuixRequired, type PublicInstance } from '@gpuix/react'
import { Button } from '../kit/Button.tsx'
import { observeElementBounds } from '../native/layout.ts'
import { N } from '../nav/glyphs.ts'
import { svgImage } from '../transcript/svgImage.ts'
import { svgNote } from '../transcript/svgFallback.ts'
import { ink, Label, useTheme } from '../ui.tsx'
import { ProblemLine } from '../problems/Line.tsx'
import { writeClipboardText } from '../platform/os.ts'
import { DockEmpty } from './parts.tsx'
import { FONT_MONO } from '../theme.ts'
import { markdownTheme } from '../transcript/kit.tsx'
import { parseHtmlPreview, parseRtfPreview, parseTable, selectedCellsTsv, selectionBounds, sortTableRows, TABLE_PAGE_ROWS, type CellSelection, type HtmlBlock, type RtfRun } from './previewFiles.ts'

const ROW_HEIGHT = 28

export function TablePreview({ source, path, copy = writeClipboardText }: {
  source: string
  path: string
  /** The clipboard write, injectable for tests. */
  copy?: (text: string) => Promise<void>
}) {
  const t = useTheme()
  const renderer = useGpuixRequired()
  const parsed = useMemo(() => parseTable(source, path), [source, path])
  const [sort, setSort] = useState<{ column: number; direction: 'asc' | 'desc' } | null>(null)
  const [page, setPage] = useState(0)
  const [selection, setSelection] = useState<CellSelection | null>(null)
  const [failure, setFailure] = useState<{ error: unknown; text: string } | null>(null)
  const [gridFocused, setGridFocused] = useState(false)
  const [seen, setSeen] = useState(source)
  const grid = useRef<PublicInstance | null>(null)
  const dragging = useRef(false)
  if (seen !== source) { setSeen(source); setSort(null); setPage(0); setSelection(null); setFailure(null) }
  const rows = useMemo(
    () => (parsed.ok && sort ? sortTableRows(parsed.table.rows, sort.column, sort.direction) : parsed.ok ? parsed.table.rows : []),
    [parsed, sort],
  )
  if (!parsed.ok) return <DockEmpty icon={N.alert} title="Couldn't preview this table" body={parsed.error} />
  const { header, columns, droppedRows } = parsed.table
  const pages = Math.max(1, Math.ceil(rows.length / TABLE_PAGE_ROWS))
  const current = Math.min(page, pages - 1)
  const shown = rows.slice(current * TABLE_PAGE_ROWS, (current + 1) * TABLE_PAGE_ROWS)
  const widths = header.map((name, column) => {
    let longest = name.length
    for (const cells of rows.slice(0, 200)) longest = Math.max(longest, (cells[column] ?? '').length)
    return Math.min(300, Math.max(88, longest * 7 + 24))
  })
  const toggleSort = (column: number) => {
    setSort((old) => old?.column === column
      ? { column, direction: old.direction === 'asc' ? 'desc' : 'asc' }
      : { column, direction: 'asc' })
    setPage(0)
    // Sorting reorders the rows under the selection's indices; an invisible
    // selection copying different cells than the ones picked would lie.
    setSelection(null)
  }
  const goPage = (next: number) => { setPage(next); setSelection(null) }
  const bounds = selection ? selectionBounds(selection) : null
  const runCopy = (text: string) => {
    setFailure(null)
    void copy(text).catch((error) => setFailure({ error, text }))
  }
  const pickCell = (row: number, column: number, extend: boolean) => {
    setSelection((old) => extend && old
      ? { ...old, focusRow: row, focusColumn: column }
      : { anchorRow: row, anchorColumn: column, focusRow: row, focusColumn: column })
    if (grid.current) renderer.focusElement?.(grid.current.id)
  }
  const onGridKey = (event: { key?: string; modifiers?: { cmd?: boolean; ctrl?: boolean; alt?: boolean; shift?: boolean }; preventDefault?: () => void }) => {
    const primary = !!(event.modifiers?.cmd || event.modifiers?.ctrl) && !event.modifiers?.alt
    if (primary && event.key === 'c') {
      // No cell selection: leave the chord to plain-text copy around the table.
      if (!selection) return
      event.preventDefault?.()
      runCopy(selectedCellsTsv(rows, selection))
      return
    }
    if (event.modifiers?.cmd || event.modifiers?.ctrl || event.modifiers?.alt) return
    const step = event.key === 'down' ? [1, 0] : event.key === 'up' ? [-1, 0] : event.key === 'right' ? [0, 1] : event.key === 'left' ? [0, -1] : null
    if (!step || !rows.length) return
    event.preventDefault?.()
    const firstShown = current * TABLE_PAGE_ROWS
    const lastShown = firstShown + shown.length - 1
    setSelection((old) => {
      if (!old) return { anchorRow: firstShown, anchorColumn: 0, focusRow: firstShown, focusColumn: 0 }
      const focusRow = Math.min(lastShown, Math.max(firstShown, old.focusRow + step[0]!))
      const focusColumn = Math.min(header.length - 1, Math.max(0, old.focusColumn + step[1]!))
      return event.modifiers?.shift
        ? { ...old, focusRow, focusColumn }
        : { anchorRow: focusRow, anchorColumn: focusColumn, focusRow, focusColumn }
    })
  }
  const notes = [
    columns > header.length ? `Showing ${header.length} of ${columns} columns; the rest are in Raw.` : '',
    droppedRows ? `${droppedRows.toLocaleString()} rows past the preview limit are in Raw.` : '',
    bounds ? `${(bounds.lastRow - bounds.firstRow + 1).toLocaleString()} × ${bounds.lastColumn - bounds.firstColumn + 1} selected` : '',
  ].filter(Boolean)
  return <div testId="file-table-preview" style={{ display: 'flex', flexDirection: 'column', flexGrow: 1, minHeight: 0, minWidth: 0 }}>
    <div ref={grid} testId="file-table-grid" role="grid" tabIndex={0} aria-label="Table cells. Arrow keys move the selection, Shift extends it, and copy copies the selected cells."
      onKeyDown={onGridKey} onFocus={() => setGridFocused(true)} onBlur={() => setGridFocused(false)} onMouseUp={() => { dragging.current = false }} onMouseLeave={() => { dragging.current = false }}
      style={{ flexGrow: 1, minHeight: 0, minWidth: 0, overflow: 'scroll', ...(gridFocused && !selection ? { boxShadow: [{ offsetX: 0, offsetY: 0, blurRadius: 0, spreadRadius: 1.5, color: t.v('--ring'), inset: true }] } : {}) }}>
      <div style={{ display: 'flex', flexDirection: 'column', width: widths.reduce((sum, width) => sum + width, 0) }}>
        <div style={{ display: 'flex', height: 32, flexShrink: 0, borderBottomWidth: 0.6, borderColor: t.borderLight, backgroundColor: t.codeSurface }}>
          {header.map((name, column) => {
            const active = sort?.column === column
            const label = active ? `${name} ${sort.direction === 'asc' ? '↑' : '↓'}` : name
            return <div key={column} role="button" tabIndex={0} testId={`file-table-header-${column}`}
              aria-label={`Sort by ${name}${active ? `, currently ${sort.direction === 'asc' ? 'ascending' : 'descending'}` : ''}`}
              onClick={() => toggleSort(column)}
              onKeyDown={(event) => { if (event.key === 'enter' || event.key === 'space') toggleSort(column) }}
              style={{ display: 'flex', alignItems: 'center', width: widths[column], flexShrink: 0, paddingLeft: 10, paddingRight: 10, cursor: 'pointer',
                borderRightWidth: column < header.length - 1 ? 0.6 : 0, borderColor: t.borderLight,
                hover: { backgroundColor: t.hover }, focusVisible: { outlineWidth: 2, outlineColor: t.v('--ring') } }}>
              <Label color={active ? t.text : t.textSecondary} size={12} weight={600} truncate style={{ pointerEvents: 'none' }}>{label}</Label>
            </div>
          })}
        </div>
        {shown.map((cells, shownRow) => {
          const row = current * TABLE_PAGE_ROWS + shownRow
          return <div key={row} testId="file-table-row" role="row"
            style={{ display: 'flex', height: ROW_HEIGHT, flexShrink: 0, borderBottomWidth: 0.6, borderColor: t.borderLight,
              backgroundColor: shownRow % 2 ? t.codeSurface : 'rgba(0, 0, 0, 0)' }}>
            {cells.map((cell, column) => {
              const selected = !!bounds && row >= bounds.firstRow && row <= bounds.lastRow && column >= bounds.firstColumn && column <= bounds.lastColumn
              const focused = !!selection && selection.focusRow === row && selection.focusColumn === column
              return <div key={column} testId={`file-table-cell-${row}-${column}`} role="gridcell" aria-selected={selected || undefined}
                aria-label={`${header[column]}, row ${row + 1}: ${cell}`}
                onMouseDown={(event) => { if (event.button === 0 || event.button === undefined) { dragging.current = !event.modifiers?.shift; pickCell(row, column, !!event.modifiers?.shift) } }}
                onMouseEnter={() => { if (dragging.current) pickCell(row, column, true) }}
                style={{ display: 'flex', alignItems: 'center', width: widths[column], flexShrink: 0, paddingLeft: 10, paddingRight: 10,
                  borderRightWidth: column < header.length - 1 ? 0.6 : 0, borderColor: t.borderLight,
                  ...(selected ? { backgroundColor: t.v('--color-background-accent') } : {}),
                  ...(focused ? { boxShadow: [{ offsetX: 0, offsetY: 0, blurRadius: 0, spreadRadius: 1.5, color: t.link, inset: true }] } : {}) }}>
                <Label color={t.text} size={12} truncate style={{ pointerEvents: 'none' }}>{cell}</Label>
              </div>
            })}
          </div>
        })}
        {rows.length === 0 && <div style={{ padding: 12 }}><Label color={t.textSecondary} size={12}>No data rows.</Label></div>}
      </div>
    </div>
    {failure && <div style={{ paddingLeft: 12, paddingRight: 12, paddingTop: 8, flexShrink: 0 }}>
      <ProblemLine testId="file-table-copy-problem" error={failure.error} action="copy the selected cells" retry={() => runCopy(failure.text)} />
    </div>}
    <div style={{ display: 'flex', alignItems: 'center', gap: 8, minHeight: 36, paddingLeft: 12, paddingRight: 4, flexShrink: 0, borderTopWidth: 0.6, borderColor: t.borderLight }}>
      <Label color={t.textSecondary} size={12} truncate style={{ flexGrow: 1 }}>
        {[rows.length ? `Rows ${(current * TABLE_PAGE_ROWS + 1).toLocaleString()}–${(current * TABLE_PAGE_ROWS + shown.length).toLocaleString()} of ${rows.length.toLocaleString()}` : '0 rows', ...notes].join(' · ')}
      </Label>
      {pages > 1 && <>
        <Button size="sm" variant="ghost" testId="file-table-previous" disabled={current === 0} onClick={() => goPage(current - 1)}>Previous</Button>
        <Label color={t.textTertiary} size={12}>{`${current + 1} of ${pages}`}</Label>
        <Button size="sm" variant="ghost" testId="file-table-next" disabled={current >= pages - 1} onClick={() => goPage(current + 1)}>Next</Button>
      </>}
    </div>
  </div>
}

export function SvgFilePreview({ source, path }: { source: string; path: string }) {
  const t = useTheme()
  const renderer = useGpuixRequired()
  const dark = t.variant === 'dark'
  const { result, image } = useMemo(() => svgImage(source, dark, t.text), [source, dark, t.text])
  const [host, setHost] = useState<PublicInstance | null>(null)
  const [box, setBox] = useState({ width: 0, height: 0 })
  const hostRef = useRef<PublicInstance | null>(null)
  useEffect(() => host ? observeElementBounds(renderer, host.id, (event) => {
    if (event.rect) setBox((old) => old.width === event.rect!.width && old.height === event.rect!.height ? old : { width: event.rect!.width, height: event.rect!.height })
  }) : undefined, [renderer, host])
  if (!image) {
    const body = result.kind === 'source' && result.reason === 'oversized'
      ? 'This SVG is over the 128 KB safe-preview limit. Switch to Source to read it.'
      : result.kind === 'source' && result.reason === 'empty'
        ? 'Nothing drawable was found in this SVG. Switch to Source to read it.'
        : "This SVG couldn't be drawn safely. Switch to Source to read it."
    return <DockEmpty icon={N.alert} title="Couldn't preview this SVG" body={body} />
  }
  const room = { width: Math.max(40, box.width - 48), height: Math.max(40, box.height - 72) }
  // The file's own size until it outgrows the pane; only then does it scale down.
  const scale = Math.min(1, room.width / image.width, room.height / image.height)
  const lightCanvas = dark && !image.themeFollowing
  const note = svgNote(result)
  return <div ref={(node: PublicInstance | null) => { hostRef.current = node; setHost(node) }} testId="file-svg-preview"
    style={{ display: 'flex', flexDirection: 'column', flexGrow: 1, minHeight: 0, minWidth: 0, alignItems: 'center', justifyContent: 'center', gap: 10, padding: 24 }}>
    <img testId="file-svg-image" src={image.path} alt={path.split('/').pop() ?? 'SVG picture'} objectFit="contain"
      style={{ width: image.width * scale, height: image.height * scale, borderRadius: 8, borderWidth: 1, borderColor: ink(t, 0.1),
        ...(lightCanvas ? { backgroundColor: '#ffffff' } : {}) }} />
    <Label color={t.textTertiary} size={12}>{`${image.width} × ${image.height}`}</Label>
    {note && <Label color={t.textSecondary} size={12} style={{ whiteSpace: 'normal', textAlign: 'center' }}>{note}</Label>}
  </div>
}

const HEADING_SIZES = [24, 20, 17, 15, 14, 13]

function HtmlBlockView({ block }: { block: HtmlBlock }) {
  const t = useTheme()
  switch (block.kind) {
    case 'heading': {
      const size = HEADING_SIZES[block.level - 1] ?? 14
      return <Label color={t.text} size={size} weight={600} lineHeight={Math.round(size * 1.3)} style={{ whiteSpace: 'normal' }}>{block.text}</Label>
    }
    case 'quote':
      return <div style={{ borderLeftWidth: 3, borderColor: t.borderLight, paddingLeft: 12 }}>
        <Label color={t.textSecondary} size={14} lineHeight={22} style={{ whiteSpace: 'normal' }}>{block.text}</Label>
      </div>
    case 'item':
      return <div style={{ display: 'flex', gap: 8, paddingLeft: block.depth * 18 }}>
        <Label color={t.textSecondary} size={14} lineHeight={22} style={{ width: 24, flexShrink: 0, textAlign: 'right' }}>{block.marker}</Label>
        <Label color={t.text} size={14} lineHeight={22} style={{ whiteSpace: 'normal', flexGrow: 1, minWidth: 0 }}>{block.text}</Label>
      </div>
    case 'pre':
      return <div style={{ backgroundColor: t.codeSurface, borderRadius: 8, padding: 12, overflowX: 'scroll' }}>
        <text style={{ color: t.text, fontSize: 12, lineHeight: 19, fontFamily: FONT_MONO, userSelect: 'text', whiteSpace: 'pre' } as never}>{block.text}</text>
      </div>
    case 'table':
      return <div style={{ display: 'flex', flexDirection: 'column', borderWidth: 0.6, borderColor: t.borderLight, borderRadius: 8, overflowX: 'scroll' }}>
        {block.rows.map((row, at) => <div key={at} testId="file-html-table-row" style={{ display: 'flex', flexShrink: 0, borderBottomWidth: at < block.rows.length - 1 ? 0.6 : 0, borderColor: t.borderLight, backgroundColor: row.header ? t.codeSurface : 'rgba(0, 0, 0, 0)' }}>
          {row.cells.map((cell, column) => <div key={column} style={{ flexGrow: 1, flexBasis: 0, minWidth: 88, paddingLeft: 10, paddingRight: 10, paddingTop: 6, paddingBottom: 6, borderRightWidth: column < row.cells.length - 1 ? 0.6 : 0, borderColor: t.borderLight }}>
            <Label color={row.header ? t.text : t.textSecondary} size={12} lineHeight={18} weight={row.header ? 600 : 400} style={{ whiteSpace: 'normal' }}>{cell}</Label>
          </div>)}
        </div>)}
      </div>
    case 'rule':
      return <div style={{ height: 1, backgroundColor: t.borderLight, flexShrink: 0 }} />
    default:
      return <Label color={t.text} size={14} lineHeight={22} style={{ whiteSpace: 'normal' }}>{block.text}</Label>
  }
}

/**
 * An HTML report as inert text blocks (`previewFiles.ts` drops every attribute
 * and embedded element), so previewing cannot run a script, load a resource or
 * follow a link. The Source switch in the file header returns to the editor.
 */
export function HtmlPreview({ source }: { source: string }) {
  const t = useTheme()
  const parsed = useMemo(() => parseHtmlPreview(source), [source])
  if (!parsed.ok) return <DockEmpty icon={N.alert} title="Couldn't preview this HTML" body={parsed.error} />
  return <div testId="file-html-preview" style={{ display: 'flex', flexDirection: 'column', flexGrow: 1, minHeight: 0, minWidth: 0 }}>
    <div style={{ flexGrow: 1, minHeight: 0, overflowY: 'scroll' }}>
      <div style={{ display: 'flex', flexDirection: 'column', gap: 12, width: '100%', maxWidth: 780, alignSelf: 'center', paddingLeft: 24, paddingRight: 24, paddingTop: 20, paddingBottom: 24 }}>
        {parsed.blocks.map((block, at) => <HtmlBlockView key={at} block={block} />)}
      </div>
    </div>
    <div style={{ display: 'flex', alignItems: 'center', minHeight: 36, paddingLeft: 12, paddingRight: 12, flexShrink: 0, borderTopWidth: 0.6, borderColor: t.borderLight }}>
      <Label color={t.textSecondary} size={12} truncate>
        {parsed.truncated
          ? `Showing the first ${parsed.blocks.length.toLocaleString()} blocks. Scripts, links and images are off. Switch to Source for the rest.`
          : 'Read-only preview. Scripts, links and images are off.'}
      </Label>
    </div>
  </div>
}

const escapeMarkdown = (text: string) => text.replace(/([\\`*_[\]<>#|~!])/g, '\\$1')

/**
 * One paragraph as Markdown built from the parsed runs. GPUIX text styles
 * have no fontStyle and a Markdown run has no intrinsic width in a flex
 * row, so the paragraph is the unit: bold, italic and strike are marks,
 * and underline rides the link style in body ink with clicks inert, since
 * Markdown has no underline mark. Super and subscript words stay at body
 * size for the same reason.
 */
function RtfParagraph({ runs }: { runs: RtfRun[] }) {
  const t = useTheme()
  const base = markdownTheme(t)
  const theme = {
    ...base, text: t.text,
    metrics: { ...base.metrics, mdTextSize: 14, mdLineHeight: 22, mdBlockGap: 0 },
    markdown: { ...base.markdown, link: { color: t.text, underline: 'always' as const } },
  }
  const source = runs.map((run) => {
    const [, lead = '', core = '', trail = ''] = /^(\s*)([\s\S]*?)(\s*)$/.exec(run.text) ?? []
    if (!core) return run.text
    let text = escapeMarkdown(core)
    if (run.bold && run.italic) text = `***${text}***`
    else if (run.bold) text = `**${text}**`
    else if (run.italic) text = `*${text}*`
    if (run.strike) text = `~~${text}~~`
    if (run.underline) text = `[${text}](#)`
    return lead + text + trail
  }).join('')
  return <markdown source={source} theme={theme} onLinkClick={() => {}} style={{ color: t.text, userSelect: 'text', minWidth: 0 } as never} />
}

/**
 * An RTF document as inert paragraphs (`previewFiles.ts` drops pictures,
 * embedded objects, field instructions and metadata), so previewing cannot
 * run or load anything. The Source switch in the file header returns to
 * the editor.
 */
export function RtfPreview({ source }: { source: string }) {
  const t = useTheme()
  const parsed = useMemo(() => parseRtfPreview(source), [source])
  if (!parsed.ok) return <DockEmpty icon={N.alert} title="Couldn't preview this RTF" body={parsed.error} />
  return <div testId="file-rtf-preview" style={{ display: 'flex', flexDirection: 'column', flexGrow: 1, minHeight: 0, minWidth: 0 }}>
    <div style={{ flexGrow: 1, minHeight: 0, overflowY: 'scroll' }}>
      <div style={{ display: 'flex', flexDirection: 'column', gap: 12, width: '100%', maxWidth: 780, alignSelf: 'center', paddingLeft: 24, paddingRight: 24, paddingTop: 20, paddingBottom: 24 }}>
        {parsed.paragraphs.map((runs, at) => <RtfParagraph key={at} runs={runs} />)}
      </div>
    </div>
    <div style={{ display: 'flex', alignItems: 'center', minHeight: 36, paddingLeft: 12, paddingRight: 12, flexShrink: 0, borderTopWidth: 0.6, borderColor: t.borderLight }}>
      <Label color={t.textSecondary} size={12} truncate>
        {parsed.truncated
          ? `Showing the first ${parsed.paragraphs.length.toLocaleString()} paragraphs. Pictures and embedded objects are off. Switch to Source for the rest.`
          : 'Read-only preview. Pictures and embedded objects are off.'}
      </Label>
    </div>
  </div>
}
