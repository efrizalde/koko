// Running-turn delivery (#249): a compact pill that rests as the mode icon alone (clock for Queue, pointer for Steer). Hover,
// keyboard focus, an open menu, a held steer modifier or an in-flight send slide the mode word and chevron out to its left;
// the icon stays on the right edge, next to the stop button, so it never moves under the pointer. The whole pill opens the
// Queue/Steer menu. Sending follows the picked mode from the keyboard: ↵ uses it, ⌘↵ (Ctrl↵) steers one send.
import { motion, useGpuix, type PublicInstance } from '@gpuix/react'
import { useEffect, useRef, useState } from 'react'
import { Icon } from '../icons.tsx'
import { revealTransform } from '../motion/kit.tsx'
import { Chevron } from '../motion/Chevron.tsx'
import { DURATION, EASE } from '../motion/tokens.ts'
import { observeElementBounds } from '../native/layout.ts'
import { Tip } from '../nav/overlay.tsx'
import { N } from '../nav/glyphs.ts'
import { shortcutLabel } from '../platform/keys.ts'
import { Label, REDUCED_MOTION, useTheme } from '../ui.tsx'
import { RADIUS, useControls } from '../kit/controls.ts'
import { Kbd } from '../kit/Kbd.tsx'
import { Spinner } from '../kit/Spinner.tsx'
import { G } from './glyphs.ts'
import { CheckMark, muted, PickerItem, PickerMenu } from './Menu.tsx'

export type DeliveryMode = 'queue' | 'steer'

/** Whether a send steers: the picked mode, overridden to steer by a held primary modifier, and never without steering support. */
export const effectiveSteer = (mode: DeliveryMode, held: boolean, canSteer: boolean): boolean => canSteer && (held || mode === 'steer')

/** The pill's short word; the menu rows carry the full names, descriptions, and shortcuts. */
export const deliveryLabel = (sending: boolean, steering: boolean): string => (sending ? 'Sending…' : steering ? 'Steer' : 'Queue')

/** Whether the pill shows its word and chevron: hover, focus, an open menu, a held steer modifier, or an in-flight send. */
export const deliveryExpanded = (state: { hover: boolean; focus: boolean; menuOpen: boolean; held: boolean; sending: boolean }): boolean =>
  state.hover || state.focus || state.menuOpen || state.held || state.sending

/** Reveal timing (DESIGN.md motion): a 250 ms smooth-out entrance, a faster 150 ms exit, and no travel under Reduce Motion. */
export const expandTiming = (expanded: boolean, reduced: boolean): { duration: number; ease: [number, number, number, number] } =>
  reduced
    ? { duration: 0, ease: [...EASE.out] }
    : expanded
      ? { duration: DURATION.fast, ease: [...EASE.smoothOut] }
      : { duration: DURATION.quick, ease: [...EASE.linear] }

/** Label widths at 13px/500 before the layout observer measures the real content (first paint and tests only). */
const LABEL_FALLBACK: Record<string, number> = { Queue: 40, Steer: 34, 'Sending…': 58 }

/** Reveal width before measurement: left padding, the word (when the footer has room for it) and its gap, then the chevron. */
export const deliveryFallbackWidth = (text: string, showLabel: boolean): number =>
  10 + (showLabel ? (LABEL_FALLBACK[text] ?? text.length * 7) + 6 : 0) + 11

export function RunningControls({
  showLabel = true,
  sending,
  steering,
  mode,
  canSend,
  canSteer,
  onModeChange,
  onSubmit,
}: {
  showLabel?: boolean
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
  const { renderer } = useGpuix()
  const [hover, setHover] = useState(false)
  const [focus, setFocus] = useState(false)
  const [menuOpen, setMenuOpen] = useState(false)
  const text = deliveryLabel(sending, steering)
  const [measured, setMeasured] = useState<{ text: string; showLabel: boolean; width: number } | null>(null)
  const contentW = measured?.text === text && measured.showLabel === showLabel ? measured.width : deliveryFallbackWidth(text, showLabel)
  const contentRef = useRef<PublicInstance | null>(null)
  useEffect(() => {
    const id = contentRef.current?.id
    if (id == null || !renderer) return
    // This non-shrinking row only changes width when its contents change. Stop observing
    // before the animated clip and every subsequent composer move can notify JS.
    const stop = observeElementBounds(renderer, { id }, (event) => {
      if (!event.rect?.width) return
      stop()
      setMeasured({ text, showLabel, width: event.rect.width })
    })
    return stop
  }, [renderer, canSteer, text, showLabel])
  const fg = t.text
  // `steering` already folds in the held modifier, so steering in Queue mode means the modifier is held right now.
  const expanded = deliveryExpanded({ hover, focus, menuOpen, held: steering && mode === 'queue', sending })
  const glyph = steering || expanded ? t.text : t.iconSecondary
  const icon = (
    <div style={{ display: 'flex', alignItems: 'center', justifyContent: 'center', width: 14, height: 14, flexShrink: 0, pointerEvents: 'none' }}>
      {sending ? <Spinner size={12} color={fg} /> : <Icon source={steering ? G.pointer : G.clock} size={14} color={glyph} style={{ pointerEvents: 'none' }} />}
    </div>
  )

  // Without steering support there is nothing to pick: the icon alone queues the follow-up.
  if (!canSteer) {
    const hint = shortcutLabel('Queue follow-up · ↵')
    const fgQueue = canSend ? t.text : c.disabled.fg
    return (
      <Tip label={hint}>
        <div
          testId="queue"
          role="button"
          tabIndex={canSend ? 0 : -1}
          aria-label={hint}
          aria-disabled={!canSend || undefined}
          onClick={canSend ? () => onSubmit(false) : undefined}
          onKeyDown={canSend ? e => { if (e.key === 'enter' || e.key === 'space') onSubmit(false) } : undefined}
          style={{
            display: 'flex', alignItems: 'center', justifyContent: 'center', width: 28, height: 28, flexShrink: 0, borderRadius: RADIUS.pill,
            cursor: canSend ? 'pointer' : 'default',
            ...(canSend ? { hover: { backgroundColor: c.chip.hover }, focusVisible: { outlineWidth: 2, outlineColor: c.focus, outlineOffset: 0 } } : {}),
          }}
        >
          {sending ? <Spinner size={12} color={fgQueue} /> : <Icon source={G.clock} size={14} color={fgQueue} style={{ pointerEvents: 'none' }} />}
        </div>
      </Tip>
    )
  }

  const timing = expandTiming(expanded, REDUCED_MOTION)
  const lit = expanded || steering
  const wash = revealTransform(lit, false)
  if (wash && !lit && !REDUCED_MOTION) wash.transition = timing
  return (
    <PickerMenu
      testId="delivery-menu"
      label={`Choose delivery mode: ${text}`}
      side="top"
      align="end"
      width={316}
      onOpenChange={setMenuOpen}
      onTriggerFocus={() => setFocus(true)}
      onTriggerBlur={() => setFocus(false)}
      trigger={(open) => (
        <Tip label={shortcutLabel(steering ? 'Steer now · ⌘ ↵' : 'After the turn · ↵')}>
        <div
          testId="delivery-pill"
          onMouseEnter={() => setHover(true)}
          onMouseLeave={() => setHover(false)}
          style={{
            display: 'flex', alignItems: 'center', height: 28, flexShrink: 0, borderRadius: RADIUS.pill, cursor: 'pointer',
            position: 'relative',
            ...(focus ? { outlineWidth: 2, outlineColor: c.focus, outlineOffset: -2 } : {}),
          }}
        >
          <div paintTransform={wash} style={{
            position: 'absolute', top: 0, right: 0, bottom: 0, left: 0, borderRadius: RADIUS.pill, pointerEvents: 'none',
            backgroundColor: steering ? c.ink(0.12) : c.chip.hover, ...(!wash && !lit ? { opacity: 0 } : {}),
          }} />
          {/* The word and chevron slide out to the left of the icon: width and opacity tween together, so the pill grows
              from its right edge and the icon stays put. */}
          <motion.div
            testId="delivery-expand"
            initial={{ width: 0, opacity: 0 }}
            animate={{ width: expanded ? contentW : 0, opacity: expanded ? 1 : 0 }}
            transition={timing}
            style={{ display: 'flex', alignItems: 'center', justifyContent: 'flex-end', height: 28, overflow: 'hidden', flexShrink: 0, pointerEvents: 'none' }}
          >
            <div
              ref={(el) => { contentRef.current = el }}
              style={{ display: 'flex', alignItems: 'center', gap: 6, height: 28, flexShrink: 0, paddingLeft: 10 }}
            >
              {showLabel && <Label color={fg} size={13} lineHeight={18} weight={500}>{text}</Label>}
              <Chevron open={open} source={N.chevronDown} turn={180} duration={0.25} size={11} color={steering ? t.text : t.iconSecondary} />
            </div>
          </motion.div>
          <div style={{ display: 'flex', alignItems: 'center', justifyContent: 'center', width: 28, height: 28, flexShrink: 0, pointerEvents: 'none' }}>
            {icon}
          </div>
        </div>
        </Tip>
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
  )
}
