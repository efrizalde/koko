import { useEffect, useMemo, useRef, useState } from 'react'
import { useGpuixRequired, type PublicInstance } from '@gpuix/react'
import { formatBytes } from '../../../../packages/koko-client/src/textPreview.ts'
import { findMatches } from '../dock/fileFind.ts'
import { registerOutputFind } from '../find/keys.ts'
import { TextField } from '../kit/Field.tsx'
import { A } from '../motion/actionGlyphs.ts'
import { IconButton } from '../kit/IconButton.tsx'
import { useNativeWindowSize } from '../native/layout-hooks.ts'
import { Dialog, useDialogClose } from '../nav/overlay.tsx'
import { N } from '../nav/glyphs.ts'
import { MONO_ADVANCE } from '../theme.ts'
import { Label, useTheme } from '../ui.tsx'
import { CopyAction } from './bubble.tsx'
import { T } from './glyphs.ts'
import { cachedCodeTheme, CODE } from './kit.tsx'
import { useTranscriptRowLease } from './Window.tsx'

// Keep UTF-16 offsets in the original string. Removing CRs before indexing
// would move every search result after the first Windows line ending.
export function outputLines(text: string) {
  const starts = [0]
  let columns = 0
  for (let start = 0; start < text.length;) {
    const next = text.indexOf('\n', start)
    const end = next < 0 ? text.length : next
    columns = Math.max(columns, text.slice(start, end).replace(/\t/g, '    ').length)
    start = end + 1
    if (start < text.length) starts.push(start)
  }
  return { starts, columns }
}

export function outputHits(text: string, starts: number[], query: string) {
  const { matches } = findMatches(text, query, { caseSensitive: false, regex: false, wholeWord: false })
  let line = 0, occurrence = 0
  return matches.map(({ start }) => {
    while (line + 1 < starts.length && starts[line + 1]! <= start) { line++; occurrence = 0 }
    return { line, activeIndex: occurrence++ }
  })
}

function CloseButton() {
  const exit = useDialogClose()
  return <IconButton testId="dialog-close" icon={N.x} motion="closePreview" label="Close" size="sm" onClick={() => exit?.()} />
}

/** One native scroll surface. Only visible lines and a small overscan mount,
 * so a line number always stays with its wrapped text, even on long results. */
export function OutputView({ text, title, onClose }: { text: string; title: string; onClose: () => void }) {
  useTranscriptRowLease(true)
  const t = useTheme()
  const renderer = useGpuixRequired()
  const { width, height } = useNativeWindowSize()
  const list = useRef<PublicInstance | null>(null)
  const field = useRef<PublicInstance | null>(null)
  const [full, setFull] = useState(false)
  const [wrap, setWrap] = useState(true)
  const [find, setFind] = useState<string | null>(null)
  const [selected, setSelected] = useState(0)
  const [range, setRange] = useState({ start: 0, end: 100 })
  const { starts, columns } = useMemo(() => outputLines(text), [text])
  const bytes = useMemo(() => formatBytes(new TextEncoder().encode(text).length), [text])
  const hits = useMemo(() => outputHits(text, starts, find ?? ''), [text, starts, find])
  const index = Math.min(selected, Math.max(0, hits.length - 1))
  const active = hits[index]
  const step = (by: number) => { if (hits.length) setSelected((index + by + hits.length) % hits.length) }
  useEffect(() => registerOutputFind(() => {
    if (field.current) renderer.focusElement?.(field.current.id)
    else setFind('')
  }), [renderer])
  useEffect(() => {
    if (active && list.current) renderer.scrollToItem?.(list.current.id, active.line, 0)
  }, [active, renderer, wrap])
  const panelWidth = Math.min(width - 32, full ? width : 860)
  const bodyHeight = Math.max(80, Math.min(height - (find === null ? 86 : 130), full ? height : 540))
  const gutter = 26 + String(starts.length).length * 8
  const start = Math.min(range.start, Math.max(0, starts.length - 100))
  const end = Math.max(start + 100, range.end)
  return <Dialog width={panelWidth} radius={CODE.radius} onClose={onClose} testId="text-detail">
    <div style={{ display: 'flex', alignItems: 'center', paddingLeft: 16, paddingRight: 10, height: 48, gap: 6, borderBottomWidth: 1, borderColor: t.borderLight }}>
      <Label size={15} weight={600} color={t.text} truncate>{title}</Label>
      {panelWidth > 460 && <Label size={12} color={t.textSecondary}>{`  ${starts.length} ${starts.length === 1 ? 'line' : 'lines'} · ${bytes}`}</Label>}
      <div style={{ flexGrow: 1 }} />
      <IconButton testId="output-find" icon={T.search} motion="findInThread" label="Find in text" active={find !== null} size="sm" onClick={() => { setFind(find === null ? '' : null); setSelected(0) }} />
      <IconButton testId="output-wrap" icon={T.textWrap} motion="wrapLines" label={wrap ? 'Disable line wrap' : 'Wrap lines'} active={wrap} size="sm" onClick={() => setWrap(!wrap)} />
      <CopyAction text={text} label="Copy all" testId="output-copy" />
      <IconButton testId="output-expand" icon={A.expandOutput} active={full} motion="expandOutput" label={full ? 'Restore size' : 'Expand viewer'} size="sm" onClick={() => setFull(!full)} />
      <CloseButton />
    </div>
    {find !== null && <div style={{ display: 'flex', alignItems: 'center', paddingLeft: 12, paddingRight: 12, gap: 8, height: 44, borderBottomWidth: 1, borderColor: t.borderLight }}>
      <TextField ref={field} autoFocus testId="output-query" label="Find in text" placeholder="Find in text" value={find} shell={{ flexGrow: 1, minWidth: 64 }}
        interceptKeys={['escape']} onKeyDown={event => { if (event.key === 'escape') { event.preventDefault(); setFind(null) } }}
        onChange={value => { setFind(value); setSelected(0) }} onSubmit={() => step(1)} />
      <Label size={12} color={t.textSecondary}>{!find ? '' : active ? `${index + 1} of ${hits.length}${hits.length === 10000 ? '+' : ''}` : 'No matches'}</Label>
      <IconButton icon={N.arrowUp} motion="findPrev" label="Previous match" size="sm" disabled={!active} onClick={() => step(-1)} />
      <IconButton icon={N.arrowDown} motion="findNext" label="Next match" size="sm" disabled={!active} onClick={() => step(1)} />
    </div>}
    <div style={{ display: 'flex', height: bodyHeight, overflowX: wrap ? 'hidden' : 'scroll', backgroundColor: t.codeSurface, paddingTop: 10, paddingBottom: 10 }}>
      <virtual-list ref={list} testId="output-lines" itemCount={starts.length} windowStart={start} estimatedItemHeight={CODE.lineHeight} overdraw={240}
        style={{ width: wrap ? '100%' : Math.max(panelWidth - 2, gutter + 32 + columns * CODE.size * MONO_ADVANCE), flexShrink: 0, height: '100%' }}
        onVisibleRange={e => {
          const a = Math.max(0, (e.startIndex ?? 0) - 16), b = (e.endIndex ?? 80) + 16
          setRange(prev => prev.start === a && prev.end === b ? prev : { start: a, end: b })
        }}>
        {starts.slice(start, end).map((offset, i) => {
          const line = start + i
          const content = text.slice(offset, starts[line + 1]).replace(/\r?\n$/, '')
          return <div key={line} style={{ display: 'flex', gap: 12, paddingRight: 16, minHeight: CODE.lineHeight, alignItems: 'flex-start' }}>
            <Label font={CODE.font} size={12} lineHeight={CODE.lineHeight} color={line === active?.line ? t.text : t.textTertiary} style={{ width: gutter, textAlign: 'right', flexShrink: 0 }}>{String(line + 1)}</Label>
            <div highlight={find ? { query: find, activeIndex: line === active?.line ? active.activeIndex : undefined } : undefined} style={{ display: 'flex', minWidth: 0, flexGrow: 1, flexShrink: 1 }}>
              <code code={content} softWrap={wrap} theme={cachedCodeTheme(t)} style={{ width: '100%', fontFamily: CODE.font, fontSize: CODE.size, lineHeight: CODE.lineHeight, userSelect: 'text' }} />
            </div>
          </div>
        })}
      </virtual-list>
    </div>
  </Dialog>
}
