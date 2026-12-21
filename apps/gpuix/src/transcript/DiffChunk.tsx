import { numberedToolRows, patchLines, type HunkCursor } from './patchInfo.ts'
// The body of a `diff` / `patch` fence (#294), drawn like the app's own diff rows: removed lines on the removed tint in the
// removed colour, added lines the same in green, `@@` hunk headers muted, context plain. The fence is cut into runs of
// neighbouring lines of one kind (`diffRuns`), so a hundred-line diff is a handful of native `<code>` elements, each with
// soft wrap and selection of its own; the text is the fence's exact source, `+` and `-` included, and Copy reads that source.
import { Fragment, memo, useMemo } from 'react'
import { Label, useTheme } from '../ui.tsx'
import { FONT_MONO, type Theme } from '../theme.ts'
import { alpha, cachedCodeTheme, CODE, muted } from './kit.tsx'
import { diffRuns, type DiffKind } from './diffFence.ts'

/** The wash behind a run: the same strength the Markdown theme gives native diffs (`diffAdd`, `diffDel`). */
export function diffTint(t: Theme, kind: DiffKind): string | undefined {
  const strength = t.variant === 'dark' ? 0.16 : 0.12
  return kind === 'add' ? alpha(t.green, strength) : kind === 'del' ? alpha(t.red, strength) : undefined
}

/** The text colour of a run. */
export function diffInk(t: Theme, kind: DiffKind): string | undefined {
  return kind === 'add' ? t.green : kind === 'del' ? t.red : kind === 'hunk' ? muted(t) : undefined
}

const themes = new WeakMap<Theme, Partial<Record<DiffKind, ReturnType<typeof cachedCodeTheme>>>>()
/** One stable code theme per (theme, kind), so memoized native nodes never see a new prop. */
export function diffRunTheme(t: Theme, kind: DiffKind) {
  let byKind = themes.get(t)
  if (!byKind) themes.set(t, (byKind = {}))
  const base = cachedCodeTheme(t)
  const ink = diffInk(t, kind)
  return (byKind[kind] ??= ink ? { ...base, text: ink, codeText: ink } : base)
}

export const DiffChunk = memo(function DiffChunk({ text, wrap, start, first = true, last = true, numbered = false }: { numbered?: boolean; start?: HunkCursor; text: string; wrap: boolean; first?: boolean; last?: boolean }) {
  const t = useTheme()
  const runs = useMemo(() => {
    const providerRows = numbered && numberedToolRows(text)
    if (providerRows) return providerRows
    const { rows } = patchLines(text, start)
    // Keep large runs batched. Long patches use the same native code path as streaming text.
    if (rows.length > 96 || !rows.some(row => row.before !== null || row.after !== null)) {
      return diffRuns(text.replace(/\n$/, '')).map(run => ({ ...run, before: null, after: null, gap: false, sign: '' }))
    }
    return rows.map(row => ({ ...row, gap: false, sign: '' }))
  }, [text, start, numbered])
  // Allow 7 px per monospace digit, sized once for the entire excerpt.
  const numberWidth = numbered ? runs.reduce((width, row) =>
    Math.max(width, String(row.before ?? '').length * 7, String(row.after ?? '').length * 7), 14) : 0
  return <div testId="code-body" style={{ display: 'flex', flexDirection: 'column', paddingTop: first ? 8 : 0, paddingBottom: last ? 8 : 0, backgroundColor: t.codeSurface, minWidth: 0, borderBottomLeftRadius: last ? CODE.radius : 0, borderBottomRightRadius: last ? CODE.radius : 0, overflow: 'hidden' }}>
    {runs.map((run, i) => {
      const tint = diffTint(t, run.kind)
      const single = run.sign !== ''
      const numbers = [run.before, run.after]
      return <Fragment key={i}>
        {single && run.gap && <div style={{ height: 1, marginTop: 4, marginBottom: 4, backgroundColor: t.borderLight }} />}
        <div testId={`diff-${run.kind}`} style={{ display: 'flex', alignItems: 'flex-start', paddingLeft: tint ? 7.6 : 9.6, paddingRight: 9.6, minWidth: 0, ...(tint ? { backgroundColor: tint, borderLeftWidth: 2, borderColor: diffInk(t, run.kind) } : {}) }}>
          {numbers.some(n => n !== null) && <div style={{ display: 'flex', gap: 5, paddingRight: single ? 5 : 10, flexShrink: 0 }}>
            {numbers.map((n, index) => <Label key={index} size={11} font={FONT_MONO} lineHeight={22} color={t.textSecondary} style={{ width: single ? numberWidth : 35, textAlign: 'right' }}>{n === null ? '' : String(n)}</Label>)}
            {single && <Label size={12} font={FONT_MONO} lineHeight={22} color={diffInk(t, run.kind) ?? t.textSecondary} style={{ width: 8, textAlign: 'center' }}>{run.kind === 'add' ? '+' : run.kind === 'del' ? '−' : ' '}</Label>}
          </div>}
          <code softWrap={wrap} code={run.text || ' '} theme={diffRunTheme(t, run.kind)} style={{ flexGrow: 1, flexShrink: 1, minWidth: 0, userSelect: 'text' }} />
        </div>
      </Fragment>
    })}
  </div>
})
