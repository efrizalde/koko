// The side-by-side diff body: removals on the left, additions on the right,
// context paired with itself (`diffPatch.ts` `splitRows`). The native diff
// element is unified-only, so split view renders the parsed patch directly:
// plain monospace rows (no syntax highlighting), line numbers in both
// gutters, and find matches lit by row.
import { memo, useMemo, useState, type ReactNode } from 'react'
import { parseUnifiedDiff, type DiffLine } from '../shared/lib/diff.ts'
import { FONT_MONO, over } from '../theme.ts'
import { alpha } from '../transcript/kit.tsx'
import { Label, useTheme } from '../ui.tsx'
import { hunkWordSegments, pickedRows, splitRows, type PickedRange, type WordSegment } from './diffPatch.ts'
import { WordDiffText } from './WordDiff.tsx'
import type { DiffSettings } from './diffSettings.ts'

const ADD = { default: undefined as string | undefined, colorblind: '#0072B2' }
const DEL = { default: undefined as string | undefined, colorblind: '#D55E00' }

const ROW_CAP = 600

export const SplitDiff = memo(function SplitDiff({ patch, palette, query, wordDiff = false, pick, onLineClick, hunkAction }: { patch: string; palette: DiffSettings['palette']; query?: string; /** The picked line range, highlighted in the body (#109). */ pick?: PickedRange | null; /** Pick out changed words inside paired lines (#302). */ wordDiff?: boolean; /** A row click starts or extends a line comment (#105), same contract as the native diff. */ onLineClick?: (side: 'new' | 'old', line: number) => void; /** Stage or unstage control for a hunk, shown at the right end of its header row. */ hunkAction?: (hunkIndex: number) => ReactNode }) {
  const t = useTheme()
  const [expanded, setExpanded] = useState(false)
  const file = useMemo(() => parseUnifiedDiff(patch)[0], [patch])
  const add = palette === 'colorblind' ? ADD.colorblind : t.green
  const del = palette === 'colorblind' ? DEL.colorblind : t.red
  const needle = query?.trim().toLowerCase() ?? ''
  const picked = new Set<DiffLine>()
  if (file && pick) for (const key of pickedRows(file.hunks, pick)) {
    const [hi, li] = key.split(':').map(Number)
    const line = file.hunks[hi!]?.lines[li!]
    if (line) picked.add(line)
  }
  if (!file) return <Label color={t.textSecondary} size={11} style={{ padding: 12 }}>No text changes</Label>
  const cell = (line: DiffLine | null, side: 'left' | 'right', segments?: WordSegment[]) => {
    const matched = !!line && !!needle && line.text.toLowerCase().includes(needle)
    const isPicked = !!line && picked.has(line)
    const base = matched ? t.v('--color-background-elevated-secondary') : line?.kind === 'add' ? over(alpha(add, 0.08), t.v('--background')) : line?.kind === 'del' ? over(alpha(del, 0.08), t.v('--background')) : t.v('--background')
    // Same pick treatment as the unified body: accent wash over the tint,
    // accent bar, accent line number.
    const bg = isPicked ? over(alpha(t.link, 0.32), base) : base === t.v('--background') ? undefined : base
    const lineNo = line ? (side === 'left' ? line.oldNo : line.newNo) : null
    return (
      <div testId={isPicked ? `picked-line-${line?.oldNo ?? ''}-${line?.newNo ?? ''}` : undefined} onClick={onLineClick && lineNo ? () => onLineClick(side === 'left' ? 'old' : 'new', lineNo) : undefined} style={{ display: 'flex', flexGrow: 1, flexShrink: 1, flexBasis: 0, minWidth: 0, backgroundColor: bg, borderLeftWidth: side === 'right' ? 1 : 3, borderColor: isPicked ? t.link : side === 'right' ? t.borderLight : 'transparent', cursor: onLineClick && lineNo ? 'pointer' : undefined }}>
        <Label color={isPicked ? t.link : t.textTertiary} size={11} weight={isPicked ? 600 : undefined} style={{ width: 36, flexShrink: 0, textAlign: 'right', paddingRight: 6, fontVariantNumeric: 'tabular-nums' } as never}>{line ? (side === 'left' ? line.oldNo : line.newNo) ?? '' : ''}</Label>
        <Label color={line?.kind === 'add' ? add : line?.kind === 'del' ? del : t.textTertiary} size={12} style={{ width: 12, flexShrink: 0 }}>{line ? (line.kind === 'add' ? '+' : line.kind === 'del' ? '−' : ' ') : ''}</Label>
        <div style={{ flexGrow: 1, minWidth: 0, overflow: 'hidden' }}>
          {segments && line ? <WordDiffText segments={segments} color={line.kind === 'add' ? add : del} /> : <text style={{ color: t.text, fontSize: 12, lineHeight: 19.8, fontFamily: FONT_MONO, userSelect: 'text', whiteSpace: 'pre' } as never}>{line?.text ?? ''}</text>}
        </div>
      </div>
    )
  }
  const totalRows = file.hunks.reduce((n, hunk) => n + splitRows(hunk.lines).length, 0)
  let budget = expanded ? Number.POSITIVE_INFINITY : ROW_CAP
  return (
    <div testId="dock-split-diff" style={{ display: 'flex', flexDirection: 'column', minWidth: 0 }}>
      {file.hunks.map((hunk, hi) => {
        const rows = splitRows(hunk.lines)
        const segments = wordDiff ? hunkWordSegments(hunk.lines) : null
        const shown = rows.slice(0, Math.max(0, budget))
        budget -= shown.length
        if (!shown.length) return null
        return (
          <div key={hi} style={{ display: 'flex', flexDirection: 'column' }}>
            <div style={{ display: 'flex', alignItems: 'center', paddingLeft: 8, paddingRight: 6, backgroundColor: t.v('--color-background-elevated-secondary') }}>
              <Label color={t.textTertiary} size={11} style={{ flexGrow: 1, paddingTop: 3, paddingBottom: 3 }}>{`@@ -${hunk.oldStart},${hunk.oldCount} +${hunk.newStart},${hunk.newCount} @@${hunk.header ? ` ${hunk.header}` : ''}`}</Label>
              {hunkAction?.(hi)}
            </div>
            {shown.map((row, ri) => (
              <div key={ri} style={{ display: 'flex', minWidth: 0 }}>{cell(row.left, 'left', row.left ? segments?.get(row.left) : undefined)}{cell(row.right, 'right', row.right ? segments?.get(row.right) : undefined)}</div>
            ))}
          </div>
        )
      })}
      {!expanded && totalRows > ROW_CAP && (
        <div role="button" aria-label="Show all rows" onClick={() => setExpanded(true)} style={{ display: 'flex', justifyContent: 'center', paddingTop: 6, paddingBottom: 6, cursor: 'pointer' }}>
          <Label color={t.textSecondary} size={11}>{`Show all ${totalRows} rows`}</Label>
        </div>
      )}
    </div>
  )
})
