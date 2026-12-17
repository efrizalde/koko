// One diff line with its changed words picked out (#302): a stronger tint
// plus semibold, so the change reads by weight as well as hue (the
// colorblind palette keeps its blue/vermillion pair). Segments are plain
// text runs in a row, the HighlightedLabel pattern; the line never wraps,
// matching the plain diff rows beside it.
import { FONT_MONO, over } from '../theme.ts'
import { alpha } from '../transcript/kit.tsx'
import { useTheme } from '../ui.tsx'
import type { WordSegment } from './diffPatch.ts'

export function WordDiffText({ segments, color, size = 12, lineHeight = 19.8 }: {
  segments: readonly WordSegment[]
  /** The row's add/delete colour; the changed runs tint from it. */
  color: string
  size?: number
  lineHeight?: number
}) {
  const t = useTheme()
  const tint = over(alpha(color, 0.28), t.v('--background'))
  return (
    <div style={{ display: 'flex', flexDirection: 'row', minWidth: 0 }}>
      {segments.map((segment, i) => (
        <text
          key={i}
          style={{
            color: t.text,
            fontSize: size,
            lineHeight,
            fontFamily: FONT_MONO,
            userSelect: 'text',
            whiteSpace: 'pre',
            flexShrink: 0,
            ...(segment.changed ? { backgroundColor: tint, fontWeight: 600 } : {}),
          } as never}
        >
          {segment.text}
        </text>
      ))}
    </div>
  )
}
