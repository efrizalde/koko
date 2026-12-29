// Your message color (#270): preset swatches plus a custom hex for the bubbles of messages you
// send, on this device (`transcript/bubbleColor.ts`). One row in the Transcript section: the
// swatches are the choice, the custom field opens under the row only when asked for, and the
// picked name sits beside the swatches so the choice reads without hovering. Each swatch paints
// the fill it will actually use under the current theme, converged for readable text.
import { useState } from 'react'
import { Label, useTheme } from '../ui.tsx'
import { useControls } from '../kit/controls.ts'
import { rgbToHex } from '../theme/catalog.ts'
import {
  OWN_BUBBLE_PRESETS,
  convergeOwnBubbleFill,
  ownBubblePresetFor,
  setOwnBubbleColor,
  useOwnBubbleColor,
} from '../transcript/bubbleColor.ts'
import { ColorField } from './ColorField.tsx'
import { Row } from './controls.tsx'

function Swatch({ label, fill, selected, testId, onPick, children }: {
  label: string
  fill: string
  selected: boolean
  testId: string
  onPick: () => void
  children?: string
}) {
  const t = useTheme()
  const c = useControls()
  return <div testId={testId} role="button" tabIndex={0} aria-label={label} aria-pressed={selected}
    onClick={onPick}
    onKeyDown={(e) => { if (e.key === 'enter' || e.key === 'space') onPick() }}
    style={{
      display: 'flex', alignItems: 'center', justifyContent: 'center',
      width: 26, height: 26, borderRadius: 13, flexShrink: 0, cursor: 'pointer',
      backgroundColor: fill,
      borderWidth: selected ? 2 : 1,
      borderColor: selected ? c.accent : t.borderHeavy,
    }}>
    {selected
      ? <div style={{ width: 6, height: 6, borderRadius: 3, backgroundColor: t.text, pointerEvents: 'none' }} />
      : children && <Label color={t.textSecondary} size={14} lineHeight={14}>{children}</Label>}
  </div>
}

export function OwnBubbleColorRow() {
  const t = useTheme()
  const chosen = useOwnBubbleColor()
  const preset = ownBubblePresetFor(chosen)
  const custom = chosen !== null && !preset
  const [customOpen, setCustomOpen] = useState(false)
  const ink = rgbToHex([t.inkRgb[0], t.inkRgb[1], t.inkRgb[2]])
  const defaultFill = t.variant === 'dark' ? t.composer : '#ffffff'
  const name = custom ? 'Custom' : preset?.label ?? 'Default'
  return <>
    <Row searchId="own-message-color" title="Your message color" testId="settings-own-bubble-color-row" wrap
      description="Tint the messages you send, on this device. Strong colors soften so the text stays readable in light and dark themes.">
      <div style={{ display: 'flex', alignItems: 'center', gap: 8 }}>
        {OWN_BUBBLE_PRESETS.map((option) => <Swatch key={option.id}
          label={option.hex ? `Your messages in ${option.label.toLowerCase()}` : 'Your messages in the theme color'}
          fill={option.hex ? convergeOwnBubbleFill(option.hex, ink) : defaultFill}
          selected={chosen === option.hex}
          testId={`settings-own-bubble-${option.id}`}
          onPick={() => { setCustomOpen(false); setOwnBubbleColor(option.hex) }} />)}
        <Swatch label="Your messages in a custom color"
          fill={custom && chosen ? convergeOwnBubbleFill(chosen, ink) : 'transparent'}
          selected={custom}
          testId="settings-own-bubble-custom"
          onPick={() => setCustomOpen((open) => !open)}>{custom ? undefined : '+'}</Swatch>
        <Label color={t.textSecondary} size={13} style={{ minWidth: 44 }}>{name}</Label>
      </div>
    </Row>
    {customOpen && <div style={{ paddingLeft: 18, paddingRight: 18, paddingBottom: 16 }}>
      <ColorField label="Custom" testId="settings-own-bubble-custom-hex"
        value={chosen ?? '#0169cc'}
        onChange={(hex) => setOwnBubbleColor(hex)} />
    </div>}
  </>
}
