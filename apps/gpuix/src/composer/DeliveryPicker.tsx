// The composer's running-turn delivery control (#249): a split pill whose main segment sends the follow-up and whose
// chevron opens the Queue/Steer menu. Split out of `Composer.tsx` so the mode and modifier behavior is testable on its own.
import { useState } from 'react'
import { Icon } from '../icons.tsx'
import { Chevron } from '../motion/Chevron.tsx'
import { Tip } from '../nav/overlay.tsx'
import { N } from '../nav/glyphs.ts'
import { isPrimary, shortcutLabel } from '../platform/keys.ts'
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

/**
 * Send while the thread runs, as a split control (#249): the main segment queues the follow-up (Enter) or, in Steer mode,
 * steers the current turn; the chevron opens a menu to pick the mode, which then persists for this composer. Holding ⌘
 * (Ctrl off macOS) still steers one send and shows the steer state while held, and ⌘↵ steers immediately. The steer state
 * carries the accent tint (colour means state); the label collapses to the icon alone in a narrow footer while the menu
 * stays reachable. Without steering support there is no menu and the button stays Queue only. The spinner stands in while
 * sending.
 */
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
  const [hover, setHover] = useState(false)
  const text = sending ? 'Sending…' : steering ? 'Steer now' : 'Queue follow-up'
  const hint = steering
    ? shortcutLabel('Steer now: guides the current turn immediately · ⌘↵')
    : shortcutLabel('Queue follow-up · ↵')
  const fg = !canSend ? c.disabled.fg : steering ? c.chip.selFg : t.text
  const glyph = !canSend ? c.disabled.fg : steering ? c.chip.selFg : hover ? t.text : t.iconSecondary
  const submit = (held: boolean) => onSubmit(effectiveSteer(mode, held, canSteer))
  const main = (
    <div
      testId="queue"
      role="button"
      tabIndex={canSend ? 0 : -1}
      aria-label={text}
      aria-disabled={!canSend || undefined}
      onClick={canSend ? (e) => submit(isPrimary(e?.modifiers)) : undefined}
      onKeyDown={canSend ? (e) => { if (e.key === 'enter' || e.key === 'space') submit(false) } : undefined}
      onMouseEnter={() => setHover(true)}
      onMouseLeave={() => setHover(false)}
      style={{
        display: 'flex', alignItems: 'center', gap: 6, height: 28, flexShrink: 0,
        paddingLeft: 10, paddingRight: canSteer ? 8 : 10, borderRadius: RADIUS.pill,
        cursor: canSend ? 'pointer' : 'default',
        ...(canSend ? { focusVisible: { outlineWidth: 2, outlineColor: c.focus, outlineOffset: 0 } } : {}),
      }}
    >
      {sending ? <Spinner size={12} color={fg} /> : <Icon source={steering ? G.pointer : G.clock} size={14} color={glyph} style={{ pointerEvents: 'none' }} />}
      {fit.model && <Label color={fg} size={13} lineHeight={18} weight={500}>{text}</Label>}
    </div>
  )
  if (!canSteer) {
    return (
      <div style={{ display: 'flex', alignItems: 'center', height: 28, borderRadius: RADIUS.pill, backgroundColor: hover && canSend ? c.chip.hover : 'rgba(0, 0, 0, 0)' }}>
        <Tip label={hint}>{main}</Tip>
      </div>
    )
  }
  return (
    <div
      style={{
        display: 'flex', alignItems: 'center', height: 28, borderRadius: RADIUS.pill,
        backgroundColor: steering ? c.chip.selBg : 'rgba(0, 0, 0, 0)',
        ...(steering ? {} : { hover: { backgroundColor: c.chip.hover } }),
      }}
    >
      <Tip label={hint}>{main}</Tip>
      <div style={{ width: 1, height: 16, flexShrink: 0, backgroundColor: t.border }} />
      <PickerMenu
        testId="delivery-menu"
        side="top"
        align="end"
        width={264}
        trigger={(open) => (
          <div
            role="button"
            aria-label="Choose how the follow-up is delivered"
            aria-expanded={open || undefined}
            style={{
              display: 'flex', alignItems: 'center', justifyContent: 'center', width: 24, height: 28, flexShrink: 0,
              borderRadius: RADIUS.pill, cursor: 'pointer',
              ...(open ? { backgroundColor: c.chip.open } : {}),
              focusVisible: { outlineWidth: 2, outlineColor: c.focus, outlineOffset: 0 },
            }}
          >
            <Chevron open={open} source={N.chevronDown} turn={180} duration={0.25} size={11} color={steering ? c.chip.selFg : t.iconSecondary} />
          </div>
        )}
      >
        <PickerItem id="queue" testId="delivery-queue" onSelect={() => onModeChange('queue')}>
          <Icon source={G.clock} size={14} color={t.iconSecondary} style={{ pointerEvents: 'none' }} />
          <div style={{ display: 'flex', flexDirection: 'column', flexGrow: 1, minWidth: 0, paddingTop: 2, paddingBottom: 2 }}>
            <Label color={t.text} size={13} lineHeight={18} weight={500}>Queue follow-up</Label>
            <Label color={muted(t, 0.7)} size={12} lineHeight={16}>Send after the current work finishes</Label>
          </div>
          <Kbd keys={['↵']} />
          <CheckMark color={t.text} visible={mode === 'queue'} />
        </PickerItem>
        <PickerItem id="steer" testId="delivery-steer" onSelect={() => onModeChange('steer')}>
          <Icon source={G.pointer} size={14} color={t.iconSecondary} style={{ pointerEvents: 'none' }} />
          <div style={{ display: 'flex', flexDirection: 'column', flexGrow: 1, minWidth: 0, paddingTop: 2, paddingBottom: 2 }}>
            <Label color={t.text} size={13} lineHeight={18} weight={500}>Steer now</Label>
            <Label color={muted(t, 0.7)} size={12} lineHeight={16}>Guide the current turn immediately</Label>
          </div>
          <Kbd keys={['⌘', '↵']} />
          <CheckMark color={t.text} visible={mode === 'steer'} />
        </PickerItem>
      </PickerMenu>
    </div>
  )
}

