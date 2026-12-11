// The composer's running-turn delivery control (#249): a compact pill that rests as the mode icon alone and expands
// on hover, keyboard focus, an open menu, a held steer modifier, or while sending to reveal the word and the chevron
// whose menu picks Queue or Steer. Split out of `Composer.tsx` so the mode, modifier, and expansion behavior is
// testable on its own.
import { motion, useGpuix, type PublicInstance } from '@gpuix/react'
import { useEffect, useRef, useState } from 'react'
import { Icon } from '../icons.tsx'
import { Chevron } from '../motion/Chevron.tsx'
import { DURATION, EASE } from '../motion/tokens.ts'
import { observeElementBounds } from '../native/layout.ts'
import { Tip } from '../nav/overlay.tsx'
import { N } from '../nav/glyphs.ts'
import { isPrimary, shortcutLabel } from '../platform/keys.ts'
import { Label, REDUCED_MOTION, useTheme } from '../ui.tsx'
import { RADIUS, useControls } from '../kit/controls.ts'
import { Kbd } from '../kit/Kbd.tsx'
import { Spinner } from '../kit/Spinner.tsx'
import { useFooterFit } from './footerWidth.tsx'
import { G } from './glyphs.ts'
import { CheckMark, muted, PickerItem, PickerMenu } from './Menu.tsx'

export type DeliveryMode = 'queue' | 'steer'

/** Whether a send steers: the picked mode, overridden to steer by a held primary modifier, and never without steering support. */
export const effectiveSteer = (mode: DeliveryMode, held: boolean, canSteer: boolean): boolean => canSteer && (held || mode === 'steer')

/** Whether the pill shows its word and chevron: any of hover, focus inside the pill, an open menu, a held steer modifier, or an in-flight send. */
export const deliveryExpanded = (state: { hover: boolean; focus: boolean; menuOpen: boolean; held: boolean; sending: boolean }): boolean =>
  state.hover || state.focus || state.menuOpen || state.held || state.sending

/** Expansion timing (DESIGN.md motion): a 250 ms smooth-out entrance, a faster 150 ms exit, and no travel under Reduce Motion. */
export const expandTiming = (expanded: boolean, reduced: boolean): { duration: number; ease: [number, number, number, number] } =>
  reduced
    ? { duration: 0, ease: [...EASE.out] }
    : expanded
      ? { duration: DURATION.fast, ease: [...EASE.smoothOut] }
      : { duration: DURATION.quick, ease: [...EASE.out] }

/** The expanded pill's short label; the menu rows carry the full names, descriptions, and shortcuts. */
export const deliveryLabel = (sending: boolean, steering: boolean): string => (sending ? 'Sending…' : steering ? 'Steer' : 'Queue')

/** Label widths at 13px/500 before the layout observer measures the real content (first paint and tests only). */
const LABEL_FALLBACK: Record<string, number> = { Queue: 40, Steer: 34, 'Sending…': 58 }

/** Reveal width before measurement: the short label when the footer shows it, plus the divider and chevron when steering is available. */
export const deliveryFallbackWidth = (text: string, canSteer: boolean, showLabel: boolean): number =>
  (showLabel ? (LABEL_FALLBACK[text] ?? text.length * 7) : 0) + (canSteer ? (showLabel ? 35 : 29) : 0)

/**
 * Send while the thread runs (#249). At rest the pill is the mode icon alone (clock for Queue, pointer for Steer,
 * the spinner while sending); the steer state carries the accent tint (colour means state) and the tooltip and
 * accessible label name the mode and its shortcut. Clicking the resting icon sends with the active mode. Hover,
 * keyboard focus on either segment, an open menu, a held ⌘/Ctrl (which steers one send and shows the steer state
 * while held), or an in-flight send expands the pill to the word plus the chevron; the chevron's menu picks the
 * mode, which then persists for this composer, and ⌘↵ steers immediately. Expansion tweens the pill's own width
 * (250 ms smooth-out in, 150 ms out; instant under Reduce Motion). In a narrow footer (< 360 px) the word stays
 * hidden and only the chevron joins the expansion, so the menu stays reachable without crowding the footer.
 * Without steering support there is no chevron or menu and the button stays Queue only.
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
  const { renderer } = useGpuix()
  const [hover, setHover] = useState(false)
  const [mainFocus, setMainFocus] = useState(false)
  const [chevronFocus, setChevronFocus] = useState(false)
  const [menuOpen, setMenuOpen] = useState(false)
  const [contentW, setContentW] = useState<number | null>(null)
  const contentRef = useRef<PublicInstance | null>(null)
  useEffect(() => {
    const id = contentRef.current?.id
    if (id == null || !renderer) return
    return observeElementBounds(renderer, { id }, (event) => { if (event.rect) setContentW(event.rect.width) })
  }, [renderer])
  const text = deliveryLabel(sending, steering)
  const hint = steering
    ? shortcutLabel('Steer now: guides the current turn immediately · ⌘↵')
    : shortcutLabel('Queue follow-up · ↵')
  const fg = !canSend ? c.disabled.fg : steering ? c.chip.selFg : t.text
  const glyph = !canSend ? c.disabled.fg : steering ? c.chip.selFg : hover || mainFocus || chevronFocus ? t.text : t.iconSecondary
  const submit = (held: boolean) => onSubmit(effectiveSteer(mode, held, canSteer))
  // `steering` already folds in the held modifier, so steering in Queue mode means the modifier is held right now.
  const expanded = deliveryExpanded({ hover, focus: mainFocus || chevronFocus, menuOpen, held: steering && mode === 'queue', sending })
  const fallbackW = deliveryFallbackWidth(text, canSteer, fit.model)
  const main = (
    <div
      testId="queue"
      role="button"
      tabIndex={canSend ? 0 : -1}
      aria-label={hint}
      aria-disabled={!canSend || undefined}
      onClick={canSend ? (e) => submit(isPrimary(e?.modifiers)) : undefined}
      onKeyDown={canSend ? (e) => { if (e.key === 'enter' || e.key === 'space') submit(false) } : undefined}
      onFocus={() => setMainFocus(true)}
      onBlur={() => setMainFocus(false)}
      style={{
        display: 'flex', alignItems: 'center', height: 28, flexShrink: 0,
        paddingLeft: 8, paddingRight: 6, borderRadius: RADIUS.pill,
        cursor: canSend ? 'pointer' : 'default',
        ...(canSend ? { focusVisible: { outlineWidth: 2, outlineColor: c.focus, outlineOffset: 0 } } : {}),
      }}
    >
      <div style={{ display: 'flex', alignItems: 'center', justifyContent: 'center', width: 14, height: 14, flexShrink: 0 }}>
        {sending ? <Spinner size={12} color={fg} /> : <Icon source={steering ? G.pointer : G.clock} size={14} color={glyph} style={{ pointerEvents: 'none' }} />}
      </div>
    </div>
  )
  const reveal = (
    <motion.div
      testId="delivery-expand"
      initial={{ width: 0 }}
      animate={{ width: expanded ? (contentW ?? fallbackW) : 0 }}
      transition={expandTiming(expanded, REDUCED_MOTION)}
      style={{ display: 'flex', alignItems: 'center', height: 28, overflow: 'hidden', flexShrink: 0 }}
    >
      <div
        ref={(el) => { contentRef.current = el }}
        style={{ display: 'flex', alignItems: 'center', height: 28, flexShrink: 0, paddingRight: 2 }}
      >
        {fit.model && (
          <div style={{ flexShrink: 0 }}>
            <Label color={fg} size={13} lineHeight={18} weight={500}>{text}</Label>
          </div>
        )}
        {canSteer && (
          <>
            <div style={{ width: 1, height: 16, flexShrink: 0, marginLeft: fit.model ? 8 : 2, backgroundColor: t.border }} />
            <PickerMenu
              testId="delivery-menu"
              side="top"
              align="end"
              width={316}
              onOpenChange={setMenuOpen}
              onTriggerFocus={() => setChevronFocus(true)}
              onTriggerBlur={() => setChevronFocus(false)}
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
          </>
        )}
      </div>
    </motion.div>
  )
  return (
    <div
      testId="delivery-pill"
      onMouseEnter={() => setHover(true)}
      onMouseLeave={() => setHover(false)}
      style={{
        display: 'flex', alignItems: 'center', height: 28, borderRadius: RADIUS.pill,
        backgroundColor: steering ? c.chip.selBg : hover && canSend ? c.chip.hover : 'rgba(0, 0, 0, 0)',
      }}
    >
      <Tip label={hint}>{main}</Tip>
      {reveal}
    </div>
  )
}
