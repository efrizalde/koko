// The composer's effort indicator: one bar per level of the active model,
// filled to the current level, with its text label. Scrolling over it steps
// one level per detent (`effortStep.ts`), hovering previews the level under
// the pointer, arrow keys step when focused, and a click opens the full
// model picker. The wheel is captured only over this indicator.
import { useRef, useState } from 'react'
import { useGpuix, type PublicInstance } from '@gpuix/react'
import { formatEffort } from '@/lib/format'
import { Label, useTheme } from '../ui.tsx'
import { filledBars, freshWheelState, previewLevel, stepEffort, wheelStep, type WheelState } from './effortStep.ts'

const BAR_WIDTH = 3
const BAR_GAP = 2
const BAR_HEIGHTS = [5, 8, 11, 14, 17, 20]

export function EffortBars({ efforts, value, disabled, onChange, onOpenPicker }: {
  efforts: string[]
  value: string | null
  disabled: boolean
  onChange: (effort: string) => Promise<boolean>
  onOpenPicker: () => void
}) {
  const t = useTheme()
  const { renderer } = useGpuix()
  const root = useRef<PublicInstance | null>(null)
  const wheel = useRef<WheelState>(freshWheelState())
  const [preview, setPreview] = useState<string | null>(null)
  const [hovered, setHovered] = useState(false)
  const shown = preview ?? value
  const filled = filledBars(efforts, shown)
  const index = shown ? efforts.indexOf(shown) : -1
  const label = shown ? formatEffort(shown) : 'Default'
  const dark = t.variant === 'dark'
  const fill = dark ? 'oklch(0.72 0.085 255)' : 'oklch(0.68 0.1 255)'
  const accent = dark ? 'oklch(0.76 0.08 255)' : 'oklch(0.62 0.1 255)'

  const commit = (next: string | null) => {
    if (!next || disabled || next === value) return
    setPreview(next)
    void onChange(next).then((ok) => { if (!ok) setPreview(null) })
  }
  const step = (direction: 1 | -1) => commit(stepEffort(efforts, preview ?? value, direction))

  return (
    <div
      ref={(el) => { root.current = el }}
      testId="effort-bars"
      role="slider"
      tabIndex={disabled ? -1 : 0}
      aria-label={`Reasoning effort: ${label}`}
      aria-valuemin={1}
      aria-valuemax={efforts.length}
      aria-valuenow={index + 1}
      aria-valuetext={label}
      aria-disabled={disabled || undefined}
      onClick={() => { if (!disabled) onOpenPicker() }}
      onMouseEnter={() => setHovered(true)}
      onMouseMove={(e) => {
        if (disabled || e.x === undefined || !root.current) return
        const bounds = renderer?.getElementBounds?.(root.current.id)
        if (bounds) setPreview(previewLevel(efforts, (e.x - bounds.x) / bounds.width))
      }}
      onMouseLeave={() => { setHovered(false); setPreview(null) }}
      onScroll={(e: { deltaY?: number; preventDefault?: () => void }) => {
        if (disabled || !e.deltaY) return
        e.preventDefault?.()
        const { step: direction, state } = wheelStep(wheel.current, e.deltaY, Date.now())
        wheel.current = state
        if (direction) step(direction)
      }}
      onKeyDown={(e) => {
        if (disabled) return
        if (e.key === 'up' || e.key === 'right') { e.preventDefault(); step(1) }
        else if (e.key === 'down' || e.key === 'left') { e.preventDefault(); step(-1) }
        else if (e.key === 'home') { e.preventDefault(); commit(efforts[0] ?? null) }
        else if (e.key === 'end') { e.preventDefault(); commit(efforts.at(-1) ?? null) }
        else if (e.key === 'enter' || e.key === 'space') { e.preventDefault(); onOpenPicker() }
      }}
      style={{ display: 'flex', alignItems: 'center', gap: 6, height: 28, paddingLeft: 6, paddingRight: 6, borderRadius: 8, cursor: disabled ? 'default' : 'pointer', opacity: disabled ? 0.5 : 1, flexShrink: 0, hover: { backgroundColor: t.hover } }}
    >
      <div style={{ display: 'flex', alignItems: 'flex-end', gap: BAR_GAP }}>
        {efforts.map((effort, i) => (
          <div key={effort} style={{ width: BAR_WIDTH, height: BAR_HEIGHTS[Math.min(i, BAR_HEIGHTS.length - 1)], borderRadius: 1, backgroundColor: i < filled ? fill : t.border, opacity: preview && effort !== value && i < filled ? 0.65 : 1 }} />
        ))}
      </div>
      <Label color={hovered || preview ? accent : t.textSecondary} size={12} lineHeight={16} weight={500} style={{ flexShrink: 0 }}>{label}</Label>
    </div>
  )
}
