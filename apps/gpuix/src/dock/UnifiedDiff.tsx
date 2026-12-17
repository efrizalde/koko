import { memo, useMemo } from 'react'
import { desktopDiffTheme } from '../native/diff.ts'
import { PR_SCROLL_LAYOUT } from '../pulls/scroll-layout.ts'
import { MONO_ADVANCE, type Theme } from '../theme.ts'
import { diffViewport } from './diffPatch.ts'
import type { DiffSettings } from './diffSettings.ts'

const SIZE = 13

export const UnifiedDiff = memo(function UnifiedDiff({ path, patch, palette, pickLine, t, viewportWidth }: {
  viewportWidth: number
  path: string
  patch: string
  palette: DiffSettings['palette']
  pickLine: (side: 'new' | 'old', line: number) => void
  t: Theme
}) {
  const theme = useMemo(() => {
    const base = desktopDiffTheme(t, false, SIZE, { palette })
    return { ...base, diff: { ...base.diff, horizontalScroll: false } }
  }, [t, palette])
  const { bounded, columns } = useMemo(() => diffViewport(patch), [patch])
  // GPUIX restricts overflowX to its own axis. The built-in diff scroller
  // converts vertical wheel ticks to horizontal movement on wide patches.
  // Reserve space for the two line-number gutters, marker and row padding.
  const minWidth = Math.ceil(columns * SIZE * MONO_ADVANCE) + 140
  return <div style={{ display: 'flex', width: '100%', minWidth: 0, overflowX: 'scroll', scrollbarColor: t.textTertiary }}>
    <diff testId={`dock-native-diff-${path}`} patch={patch} theme={theme}
      scroll={bounded} {...(bounded ? PR_SCROLL_LAYOUT : {})}
      style={{ userSelect: 'text', width: Math.max(viewportWidth, minWidth), ...(bounded ? { height: 360 } : {}) }}
      onLineClick={({ oldLine, newLine }) => {
        if (newLine && newLine > 0) pickLine('new', newLine)
        else if (oldLine) pickLine('old', oldLine)
      }} />
  </div>
})
