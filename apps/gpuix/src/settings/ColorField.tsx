// Compact inline color picker: swatch preview, editable 6-digit hex input,
// Koko signature quick swatches, and Hue/Saturation/Lightness sliders.
import { useState } from 'react'
import { KOKO_COLORS } from '../../../../packages/koko-client/src/brand.ts'
import { TextField } from '../kit/Field.tsx'
import { Slider } from '../kit/Slider.tsx'
import { useControls } from '../kit/controls.ts'
import { hexToHsl, hslToHex, isValidHex6 } from '../theme/catalog.ts'
import { Label, useTheme } from '../ui.tsx'

const QUICK_SWATCHES = [
  KOKO_COLORS.lime,
  '#526d28',
  KOKO_COLORS.carbon,
  KOKO_COLORS.bone,
  '#0169cc',
  '#cba6f7',
  '#7aa2f7',
  '#ff79c6',
  '#40c977',
  '#fa423e',
  '#e6b450',
  '#88c0d0',
] as const

export function ColorField({
  label,
  value,
  onChange,
  testId,
}: {
  label: string
  value: string
  onChange: (hex: string) => void
  testId?: string
}) {
  const t = useTheme()
  const c = useControls()
  const [open, setOpen] = useState(false)
  const [draft, setDraft] = useState(value)
  const [lastValue, setLastValue] = useState(value)
  if (lastValue !== value) {
    setLastValue(value)
    setDraft(value)
  }

  const hsl = hexToHsl(value)
  const invalid = !isValidHex6(draft)

  const handleText = (next: string) => {
    const withHash = next.startsWith('#') || next === '' ? next : `#${next}`
    setDraft(withHash)
    if (isValidHex6(withHash)) onChange(withHash.toLowerCase())
  }

  return (
    <div style={{ display: 'flex', flexDirection: 'column', gap: 6 }}>
      <div style={{ display: 'flex', alignItems: 'center', justifyContent: 'space-between', gap: 12 }}>
        <Label color={t.text} size={13} weight={500}>{label}</Label>
        <div style={{ display: 'flex', alignItems: 'center', gap: 8 }}>
          <div
            testId={testId ? `${testId}-swatch` : undefined}
            role="button"
            tabIndex={0}
            aria-label={`Adjust ${label} color`}
            aria-expanded={open}
            onClick={() => setOpen((v) => !v)}
            onKeyDown={(e) => { if (e.key === 'enter' || e.key === 'space') setOpen((v) => !v) }}
            style={{
              width: 24,
              height: 24,
              borderRadius: 6,
              backgroundColor: value,
              borderWidth: 1,
              borderColor: open ? c.accent : t.borderHeavy,
              cursor: 'pointer',
              flexShrink: 0,
            }}
          />
          <TextField
            testId={testId}
            label={`${label} hex color`}
            value={draft}
            onChange={handleText}
            size="sm"
            mono
            width={92}
            invalid={invalid}
            placeholder="#151515"
          />
        </div>
      </div>
      {open && (
        <div
          style={{
            display: 'flex',
            flexDirection: 'column',
            gap: 8,
            padding: 10,
            borderRadius: 8,
            backgroundColor: c.ink(0.04),
            borderWidth: 1,
            borderColor: t.borderLight,
          }}
        >
          <div style={{ display: 'flex', flexWrap: 'wrap', gap: 6 }}>
            {QUICK_SWATCHES.map((swatch) => (
              <div
                key={swatch}
                role="button"
                tabIndex={0}
                aria-label={`Pick ${swatch}`}
                onClick={() => onChange(swatch.toLowerCase())}
                onKeyDown={(e) => { if (e.key === 'enter' || e.key === 'space') onChange(swatch.toLowerCase()) }}
                style={{
                  width: 18,
                  height: 18,
                  borderRadius: 4,
                  backgroundColor: swatch,
                  borderWidth: value.toLowerCase() === swatch.toLowerCase() ? 2 : 1,
                  borderColor: value.toLowerCase() === swatch.toLowerCase() ? c.accent : t.border,
                  cursor: 'pointer',
                }}
              />
            ))}
          </div>
          <div style={{ display: 'flex', alignItems: 'center', justifyContent: 'space-between', gap: 8 }}>
            <Label color={t.textSecondary} size={11}>Hue</Label>
            <Slider
              aria-label={`${label} hue`}
              ariaValueText={`${hsl.h} degrees`}
              value={hsl.h}
              min={0}
              max={360}
              valueLabel={`${hsl.h}°`}
              onChange={(h) => onChange(hslToHex(h, hsl.s, hsl.l))}
              onCommit={(h) => onChange(hslToHex(h, hsl.s, hsl.l))}
            />
          </div>
          <div style={{ display: 'flex', alignItems: 'center', justifyContent: 'space-between', gap: 8 }}>
            <Label color={t.textSecondary} size={11}>Saturation</Label>
            <Slider
              aria-label={`${label} saturation`}
              ariaValueText={`${hsl.s} percent`}
              value={hsl.s}
              min={0}
              max={100}
              valueLabel={`${hsl.s}%`}
              onChange={(s) => onChange(hslToHex(hsl.h, s, hsl.l))}
              onCommit={(s) => onChange(hslToHex(hsl.h, s, hsl.l))}
            />
          </div>
          <div style={{ display: 'flex', alignItems: 'center', justifyContent: 'space-between', gap: 8 }}>
            <Label color={t.textSecondary} size={11}>Lightness</Label>
            <Slider
              aria-label={`${label} lightness`}
              ariaValueText={`${hsl.l} percent`}
              value={hsl.l}
              min={0}
              max={100}
              valueLabel={`${hsl.l}%`}
              onChange={(l) => onChange(hslToHex(hsl.h, hsl.s, l))}
              onCommit={(l) => onChange(hslToHex(hsl.h, hsl.s, l))}
            />
          </div>
        </div>
      )}
    </div>
  )
}
