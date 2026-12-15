// Read-only previews for table and SVG files (#48), beside the Markdown preview.
// A table sorts by its header and pages its rows, so a large dataset stays bounded;
// the Raw switch in the file header returns to the editor. An SVG draws only the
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
import { DockEmpty } from './parts.tsx'
import { parseTable, sortTableRows, TABLE_PAGE_ROWS } from './previewFiles.ts'

const ROW_HEIGHT = 28

export function TablePreview({ source, path }: { source: string; path: string }) {
  const t = useTheme()
  const parsed = useMemo(() => parseTable(source, path), [source, path])
  const [sort, setSort] = useState<{ column: number; direction: 'asc' | 'desc' } | null>(null)
  const [page, setPage] = useState(0)
  const [seen, setSeen] = useState(source)
  if (seen !== source) { setSeen(source); setSort(null); setPage(0) }
  const rows = useMemo(
    () => (parsed.ok && sort ? sortTableRows(parsed.table.rows, sort.column, sort.direction) : parsed.ok ? parsed.table.rows : []),
    [parsed, sort],
  )
  if (!parsed.ok) return <DockEmpty icon={N.note} title="Couldn't preview this table" body={parsed.error} />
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
  }
  const notes = [
    columns > header.length ? `Showing ${header.length} of ${columns} columns; the rest are in Raw.` : '',
    droppedRows ? `${droppedRows.toLocaleString()} rows past the preview limit are in Raw.` : '',
  ].filter(Boolean)
  return <div testId="file-table-preview" style={{ display: 'flex', flexDirection: 'column', flexGrow: 1, minHeight: 0, minWidth: 0 }}>
    <div style={{ flexGrow: 1, minHeight: 0, minWidth: 0, overflow: 'scroll' }}>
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
        {shown.map((cells, row) => <div key={current * TABLE_PAGE_ROWS + row} testId="file-table-row"
          style={{ display: 'flex', height: ROW_HEIGHT, flexShrink: 0, borderBottomWidth: 0.6, borderColor: t.borderLight,
            backgroundColor: row % 2 ? t.codeSurface : 'rgba(0, 0, 0, 0)' }}>
          {cells.map((cell, column) => <div key={column} style={{ display: 'flex', alignItems: 'center', width: widths[column], flexShrink: 0, paddingLeft: 10, paddingRight: 10,
            borderRightWidth: column < header.length - 1 ? 0.6 : 0, borderColor: t.borderLight }}>
            <Label color={t.text} size={12} truncate>{cell}</Label>
          </div>)}
        </div>)}
        {rows.length === 0 && <div style={{ padding: 12 }}><Label color={t.textSecondary} size={12}>No data rows.</Label></div>}
      </div>
    </div>
    <div style={{ display: 'flex', alignItems: 'center', gap: 8, minHeight: 36, paddingLeft: 12, paddingRight: 4, flexShrink: 0, borderTopWidth: 0.6, borderColor: t.borderLight }}>
      <Label color={t.textSecondary} size={12} truncate style={{ flexGrow: 1 }}>
        {[rows.length ? `Rows ${(current * TABLE_PAGE_ROWS + 1).toLocaleString()}–${(current * TABLE_PAGE_ROWS + shown.length).toLocaleString()} of ${rows.length.toLocaleString()}` : '0 rows', ...notes].join(' · ')}
      </Label>
      {pages > 1 && <>
        <Button size="sm" variant="ghost" testId="file-table-previous" disabled={current === 0} onClick={() => setPage(current - 1)}>Previous</Button>
        <Label color={t.textTertiary} size={12}>{`${current + 1} of ${pages}`}</Label>
        <Button size="sm" variant="ghost" testId="file-table-next" disabled={current >= pages - 1} onClick={() => setPage(current + 1)}>Next</Button>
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
    return <DockEmpty icon={N.note} title="Couldn't preview this SVG" body={body} />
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
