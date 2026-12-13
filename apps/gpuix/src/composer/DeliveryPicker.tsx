// Running-turn delivery (#249): keep the picker and submit targets stationary, even during a modifier change.
import { useState } from 'react'
import { Icon } from '../icons.tsx'
import { Chevron } from '../motion/Chevron.tsx'
import { Tip } from '../nav/overlay.tsx'
import { N } from '../nav/glyphs.ts'
import { isPrimaryNotAltGr, shortcutLabel } from '../platform/keys.ts'
import { Label, useTheme } from '../ui.tsx'
import { RADIUS, useControls } from '../kit/controls.ts'
import { Kbd } from '../kit/Kbd.tsx'
import { Spinner } from '../kit/Spinner.tsx'
import { useFooterFit } from './footerWidth.tsx'
import { G } from './glyphs.ts'
import { CheckMark, muted, PickerItem, PickerMenu } from './Menu.tsx'

export type DeliveryMode = 'queue' | 'steer'

/** Whether a send steers: the picked mode, overridden to steer by a held primary modifier, and never without steering support. */
export const effectiveSteer = (mode: DeliveryMode, held: boolean, canSteer: boolean): boolean => canSteer && (held || mode === 'steer')

/** The menu rows carry the full names, descriptions, and shortcuts. */
export const deliveryLabel = (sending: boolean, steering: boolean): string => (sending ? 'Sending…' : steering ? 'Steer' : 'Queue')

/** The icon submits. The entire word and chevron pick a persistent mode; holding ⌘/Ctrl only overrides one send. */
export function RunningControls({
  sending,
  steering,
  mode,
  canSend,
  canSteer,
  onModeChange,
  onSubmit,
}: {
  sending: boolean
  steering: boolean
  mode: DeliveryMode
  canSend: boolean
  canSteer: boolean
  onModeChange: (mode: DeliveryMode) => void
  onSubmit: (steer: boolean) => void
}) {
  const t = useTheme()
  const c = useControls()
  const fit = useFooterFit()
  const [pickerFocus, setPickerFocus] = useState(false)
  const text = deliveryLabel(sending, steering)
  const hint = steering
    ? shortcutLabel('Steer now: guides the current turn immediately · ⌘↵')
    : shortcutLabel('Queue follow-up · ↵')
  const fg = !canSend ? c.disabled.fg : steering ? c.chip.selFg : t.text
  const submit = (held: boolean) => onSubmit(effectiveSteer(mode, held, canSteer))
  return (
    <div
      testId="delivery-pill"
      style={{
        display: 'flex', alignItems: 'center', height: 28, flexShrink: 0, borderRadius: RADIUS.pill,
        backgroundColor: steering ? c.chip.selBg : c.chip.bg,
      }}
    >
      {canSteer && (
        <PickerMenu
          testId="delivery-menu"
          label={`Choose delivery mode: ${text}`}
          side="top"
          align="end"
          width={316}
          onTriggerFocus={() => setPickerFocus(true)}
          onTriggerBlur={() => setPickerFocus(false)}
          trigger={(open) => (
            <div style={{
              display: 'flex', alignItems: 'center', height: 28, flexShrink: 0, cursor: 'pointer',
              borderTopLeftRadius: RADIUS.pill, borderBottomLeftRadius: RADIUS.pill,
              backgroundColor: open ? c.chip.open : 'transparent',
              hover: { backgroundColor: c.chip.hover },
              ...(pickerFocus ? { outlineWidth: 2, outlineColor: c.focus, outlineOffset: -2 } : {}),
            }}>
              <div style={{ display: 'flex', alignItems: 'center', justifyContent: 'center', minWidth: fit.model ? 74 : 28, gap: 6, paddingLeft: 10, paddingRight: 7, pointerEvents: 'none' }}>
                {fit.model && <Label color={steering ? c.chip.selFg : t.text} size={13} lineHeight={18} weight={500}>{text}</Label>}
                <Chevron open={open} source={N.chevronDown} turn={180} duration={0.25} size={11} color={steering ? c.chip.selFg : t.iconSecondary} />
              </div>
              <div style={{ width: 1, height: 16, backgroundColor: t.border, pointerEvents: 'none' }} />
            </div>
          )}
        >
          <PickerItem id="queue" testId="delivery-queue" onSelect={() => onModeChange('queue')}>
            <Icon source={G.clock} size={14} color={t.iconSecondary} style={{ pointerEvents: 'none' }} />
            <div style={{ display: 'flex', flexDirection: 'column', flexGrow: 1, minWidth: 0, paddingTop: 2, paddingBottom: 2 }}>
              <Label color={t.text} size={13} lineHeight={18} weight={500}>Queue follow-up</Label>
              <Label color={muted(t, 0.7)} size={12} lineHeight={16}>After the current work finishes</Label>
            </div>
            <Kbd keys={['↵']} />
            <CheckMark color={t.text} visible={mode === 'queue'} />
          </PickerItem>
          <PickerItem id="steer" testId="delivery-steer" onSelect={() => onModeChange('steer')}>
            <Icon source={G.pointer} size={14} color={t.iconSecondary} style={{ pointerEvents: 'none' }} />
            <div style={{ display: 'flex', flexDirection: 'column', flexGrow: 1, minWidth: 0, paddingTop: 2, paddingBottom: 2 }}>
              <Label color={t.text} size={13} lineHeight={18} weight={500}>Steer now</Label>
              <Label color={muted(t, 0.7)} size={12} lineHeight={16}>Guide the current turn now</Label>
            </div>
            <Kbd keys={['⌘', '↵']} />
            <CheckMark color={t.text} visible={mode === 'steer'} />
          </PickerItem>
        </PickerMenu>
      )}
      <Tip label={hint}>
        <div
          testId="queue"
          role="button"
          tabIndex={canSend ? 0 : -1}
          aria-label={hint}
          aria-disabled={!canSend || undefined}
          onClick={canSend ? e => submit(isPrimaryNotAltGr(e.modifiers)) : undefined}
          onKeyDown={canSend ? e => { if (e.key === 'enter' || e.key === 'space') submit(isPrimaryNotAltGr(e.modifiers)) } : undefined}
          style={{
            display: 'flex', alignItems: 'center', height: 28, gap: 6, flexShrink: 0,
            paddingLeft: 7, paddingRight: 7, borderTopRightRadius: RADIUS.pill, borderBottomRightRadius: RADIUS.pill,
            ...(!canSteer ? { borderRadius: RADIUS.pill } : {}),
            cursor: canSend ? 'pointer' : 'default',
            ...(canSend ? { hover: { backgroundColor: c.chip.hover }, focusVisible: { outlineWidth: 2, outlineColor: c.focus, outlineOffset: 0 } } : {}),
          }}
        >
          {!canSteer && fit.model && <Label color={fg} size={13} lineHeight={18} weight={500} style={{ pointerEvents: 'none' }}>{text}</Label>}
          <div style={{ display: 'flex', alignItems: 'center', justifyContent: 'center', width: 14, height: 14, flexShrink: 0 }}>
            {sending ? <Spinner size={12} color={fg} /> : <Icon source={steering ? G.pointer : G.clock} size={14} color={fg} style={{ pointerEvents: 'none' }} />}
          </div>
        </div>
      </Tip>
    </div>
  )
}
