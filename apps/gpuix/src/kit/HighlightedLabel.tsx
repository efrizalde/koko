// A one-line label with search-match ranges picked out in the accent ink.
// Segments render as separate text runs (the bubble's chip pattern); matched
// runs never shrink, plain runs ellipsize first.
import type { StyleDesc } from '@gpuix/react'
import { searchSegments, type SearchMatchRange } from '../../../../packages/koko-client/src/searchText.ts'
import { FONT_UI } from '../theme.ts'
import { Label, truncatedDirectionStyle, useTheme } from '../ui.tsx'

export function HighlightedLabel({
  text,
  ranges,
  color,
  size = 14,
  lineHeight,
  style,
}: {
  text: string
  ranges?: readonly SearchMatchRange[]
  color: string
  size?: number
  lineHeight?: number
  style?: StyleDesc
}) {
  const t = useTheme()
  if (!ranges?.length) {
    return (
      <Label color={color} size={size} lineHeight={lineHeight} truncate style={style}>
        {text}
      </Label>
    )
  }
  return (
    <div style={{ display: 'flex', flexDirection: 'row', minWidth: 0, overflow: 'hidden', ...style }}>
      {searchSegments(text, ranges).map((segment, index) => (
        <text
          key={index}
          style={{
            color: segment.matched ? t.link : color,
            fontSize: size,
            fontFamily: FONT_UI,
            whiteSpace: 'nowrap',
            userSelect: 'none',
            ...(lineHeight ? { lineHeight } : {}),
            ...(segment.matched
              ? { fontWeight: 600, flexShrink: 0 }
              : { minWidth: 0, overflow: 'hidden', textOverflow: 'ellipsis', ...truncatedDirectionStyle(text) }),
          }}
        >
          {segment.text}
        </text>
      ))}
    </div>
  )
}
