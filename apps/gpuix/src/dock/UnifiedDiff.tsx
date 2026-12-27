// The unified diff body. At rest it is the native diff element (row
// virtualization, its own horizontal scroller). A picked line range also
// renders the parsed rows, because the native element cannot mark the pick.
// With word-level changes on (#302) the parsed patch renders directly
// instead, like the split
// layout, so paired lines can pick out their changed words; the native
// element's wordDiff stays omitted (see `native/diff.ts`). The word body
// keeps the same contract: both line-number gutters, markers, a row
// click for line comments, long lines horizontally scrollable, and a
// 600-row cap with an explicit show-all.
import { memo, useMemo, useState, type ReactNode } from 'react'
import { desktopDiffTheme } from '../native/diff.ts'
import { PR_SCROLL_LAYOUT } from '../pulls/scroll-layout.ts'
import { FONT_MONO, MONO_ADVANCE, over, type Theme } from '../theme.ts'
import { parseUnifiedDiff, type DiffLine } from '../shared/lib/diff.ts'
import { alpha } from '../transcript/kit.tsx'
import { Label } from '../ui.tsx'
import { diffViewport, hunkWordSegments, pickedRows, type PickedRange } from './diffPatch.ts'
import { useAutoHideScrollbar } from './autoHideScrollbar.ts'
import { WordDiffText } from './WordDiff.tsx'
import type { DiffSettings } from './diffSettings.ts'

const SIZE = 13
const ROW_CAP = 600

export const UnifiedDiff = memo(function UnifiedDiff({ path, patch, palette, wordDiff = false, pick, pickLine, t, viewportWidth, glass = false, bounded: boundedOverride, testId, hunkAction }: {
  viewportWidth: number
  path: string
  patch: string
  palette?: DiffSettings['palette']
  /** Pick out changed words inside paired lines (#302). */
  wordDiff?: boolean
  /** The picked line range, highlighted in the body (#109). The native element has no selected-range prop, so a pick renders the parsed rows instead. */
  pick?: PickedRange | null
  pickLine: (side: 'new' | 'old', line: number) => void
  t: Theme
  glass?: boolean
  bounded?: boolean
  testId?: string
  /** Stage or unstage control for a hunk, on its header row in the word layout. */
  hunkAction?: (hunkIndex: number) => ReactNode
}) {
  const theme = useMemo(() => {
    const base = desktopDiffTheme(t, false, SIZE, { palette, glass })
    return { ...base, diff: { ...base.diff, horizontalScroll: false } }
  }, [t, palette, glass])
  const { bounded: autoBounded, columns } = useMemo(() => diffViewport(patch), [patch])
  const bounded = boundedOverride ?? autoBounded
  const scrollbar = useAutoHideScrollbar(t.variant === 'dark')
  // GPUIX restricts overflowX to its own axis. The built-in diff scroller
  // converts vertical wheel ticks to horizontal movement on wide patches.
  // Reserve space for the two line-number gutters, marker and row padding.
  const minWidth = Math.ceil(columns * SIZE * MONO_ADVANCE) + 140
  if (wordDiff || pick) return <WordUnifiedDiff path={path} patch={patch} palette={palette} wordDiff={wordDiff} pick={pick} bounded={bounded} pickLine={pickLine} t={t} viewportWidth={viewportWidth} minWidth={minWidth} hunkAction={hunkAction} />
  return <div
    onScrollChange={scrollbar.onScroll}
    onMouseEnter={scrollbar.onMouseEnter}
    onMouseLeave={scrollbar.onMouseLeave}
    style={{ display: 'flex', width: '100%', minWidth: 0, overflowX: 'scroll', scrollbarColor: scrollbar.scrollbarColor, scrollbarWidth: scrollbar.scrollbarWidth }}
  >
    <diff testId={testId ?? `dock-native-diff-${path}`} patch={patch} theme={theme}
      scroll={bounded} {...(bounded ? PR_SCROLL_LAYOUT : {})}
      style={{ userSelect: 'text', width: Math.max(viewportWidth, minWidth), ...(bounded ? { height: 360 } : {}) }}
      onLineClick={({ oldLine, newLine }) => {
        if (newLine && newLine > 0) pickLine('new', newLine)
        else if (oldLine) pickLine('old', oldLine)
      }} />
  </div>
})

const WordUnifiedDiff = memo(function WordUnifiedDiff({ path, patch, palette, wordDiff = false, pick, bounded = false, pickLine, t, viewportWidth, minWidth, hunkAction }: {
  path: string
  patch: string
  palette?: DiffSettings['palette']
  wordDiff?: boolean
  pick?: PickedRange | null
  bounded?: boolean
  pickLine: (side: 'new' | 'old', line: number) => void
  t: Theme
  viewportWidth: number
  minWidth: number
  hunkAction?: (hunkIndex: number) => ReactNode
}) {
  const [expanded, setExpanded] = useState(false)
  const scrollbar = useAutoHideScrollbar(t.variant === 'dark')
  const file = useMemo(() => parseUnifiedDiff(patch)[0], [patch])
  const add = palette === 'colorblind' ? '#0072B2' : t.green
  const del = palette === 'colorblind' ? '#D55E00' : t.red
  if (!file) return <Label color={t.textSecondary} size={11} style={{ padding: 12 }}>No text changes</Label>
  const totalRows = file.hunks.reduce((n, hunk) => n + hunk.lines.length, 0)
  const picked = pick ? pickedRows(file.hunks, pick) : null
  let budget = expanded ? Number.POSITIVE_INFINITY : ROW_CAP
  const row = (line: DiffLine, segments: ReturnType<typeof hunkWordSegments>, isPicked: boolean) => {
    const base = line.kind === 'add' ? over(alpha(add, 0.08), t.v('--background')) : line.kind === 'del' ? over(alpha(del, 0.08), t.v('--background')) : t.v('--background')
    // The pick reads over the add or delete tint, with an accent bar and
    // accent line numbers, so a picked row never matches its neighbour.
    const bg = isPicked ? over(alpha(t.link, 0.32), base) : base === t.v('--background') ? undefined : base
    const lineSegments = segments.get(line)
    return (
      <div
        testId={isPicked ? `picked-line-${line.oldNo ?? ''}-${line.newNo ?? ''}` : undefined}
        onClick={() => { if (line.newNo) pickLine('new', line.newNo); else if (line.oldNo) pickLine('old', line.oldNo) }}
        style={{ display: 'flex', minWidth: 0, backgroundColor: bg, borderLeftWidth: 3, borderColor: isPicked ? t.link : 'transparent', cursor: 'pointer' }}
      >
        <Label color={isPicked ? t.link : t.textTertiary} size={11} weight={isPicked ? 600 : undefined} style={{ width: 36, flexShrink: 0, textAlign: 'right', paddingRight: 6, fontVariantNumeric: 'tabular-nums' } as never}>{line.oldNo ?? ''}</Label>
        <Label color={isPicked ? t.link : t.textTertiary} size={11} weight={isPicked ? 600 : undefined} style={{ width: 36, flexShrink: 0, textAlign: 'right', paddingRight: 6, fontVariantNumeric: 'tabular-nums' } as never}>{line.newNo ?? ''}</Label>
        <Label color={line.kind === 'add' ? add : line.kind === 'del' ? del : t.textTertiary} size={12} style={{ width: 12, flexShrink: 0 }}>{line.kind === 'add' ? '+' : line.kind === 'del' ? '−' : ' '}</Label>
        <div style={{ flexGrow: 1, minWidth: 0, overflow: 'hidden' }}>
          {lineSegments
            ? <WordDiffText segments={lineSegments} color={line.kind === 'add' ? add : del} size={SIZE} lineHeight={SIZE * 1.65} />
            : <text style={{ color: t.text, fontSize: SIZE, lineHeight: SIZE * 1.65, fontFamily: FONT_MONO, userSelect: 'text', whiteSpace: 'pre' } as never}>{line.text}</text>}
        </div>
      </div>
    )
  }
  return (
    <div
      onScrollChange={scrollbar.onScroll}
      onMouseEnter={scrollbar.onMouseEnter}
      onMouseLeave={scrollbar.onMouseLeave}
      style={{ display: 'flex', width: '100%', minWidth: 0, overflowX: 'scroll', ...(bounded ? { height: 360, overflowY: 'scroll' } : {}), scrollbarColor: scrollbar.scrollbarColor, scrollbarWidth: scrollbar.scrollbarWidth }}
    >
      <div testId={`dock-word-diff-${path}`} style={{ display: 'flex', flexDirection: 'column', width: Math.max(viewportWidth, minWidth), flexShrink: 0 }}>
        {file.hunks.map((hunk, hi) => {
          const shown = hunk.lines.slice(0, Math.max(0, budget))
          budget -= shown.length
          if (!shown.length) return null
          const segments = wordDiff ? hunkWordSegments(hunk.lines) : new Map()
          return (
            <div key={hi} style={{ display: 'flex', flexDirection: 'column' }}>
              <div style={{ display: 'flex', alignItems: 'center', paddingLeft: 8, paddingRight: 6, backgroundColor: t.v('--color-background-elevated-secondary') }}>
              <Label color={t.textTertiary} size={11} style={{ flexGrow: 1, paddingTop: 3, paddingBottom: 3 }}>{`@@ -${hunk.oldStart},${hunk.oldCount} +${hunk.newStart},${hunk.newCount} @@${hunk.header ? ` ${hunk.header}` : ''}`}</Label>
              {hunkAction?.(hi)}
            </div>
              {shown.map((line, li) => <div key={li}>{row(line, segments, !!picked?.has(`${hi}:${li}`))}</div>)}
            </div>
          )
        })}
        {!expanded && totalRows > ROW_CAP && (
          <div role="button" aria-label="Show all rows" onClick={() => setExpanded(true)} style={{ display: 'flex', justifyContent: 'center', paddingTop: 6, paddingBottom: 6, cursor: 'pointer' }}>
            <Label color={t.textSecondary} size={11}>{`Show all ${totalRows} rows`}</Label>
          </div>
        )}
      </div>
    </div>
  )
})
