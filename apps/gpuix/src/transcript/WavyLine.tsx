// The wavy rule either side of a transcript event line: "∿∿∿ Opus 5.5 · High ∿∿∿", "∿∿∿ New session ∿∿∿", "∿∿∿ Compacted… ∿∿∿".
// One wave source per side, wider than any transcript column, clipped by its flexing box. Each side starts its wave at the
// label, so the two halves mirror each other however wide the column is. Every event row shares the same vertical rhythm.
// The wave is Koko's brand accent (lime in dark, olive in light, DESIGN.md "Colors"), kept translucent so it reads as a
// mark between turns, not a control; "Where you left off" uses the stronger `mark` tone.
import type { PaintTransformProps } from '@gpuix/native/host'
import { useMemo, type ReactNode } from 'react'
import { KOKO_COLORS } from '../../../../packages/koko-client/src/brand.ts'
import { enterTransform, fadeTransform, lineEnterTransform } from '../motion/kit.tsx'
import { type Theme } from '../theme.ts'
import { Tip } from '../nav/overlay.tsx'
import { Label, useTheme } from '../ui.tsx'
import { Collapse } from '../motion/kit.tsx'
import { alpha, Chevron, muted } from './kit.tsx'

/** Space above and below an event row; the label line sits between. */
export const WAVE_ROW_GAP = 16
/** Height of the label line (a 16px label with 3px of hover padding each way). */
export const WAVE_LABEL_HEIGHT = 22
/** What the virtual list should expect for one event row. */
export const WAVE_ROW_ESTIMATE = WAVE_ROW_GAP * 2 + WAVE_LABEL_HEIGHT

const HEIGHT = 8
const HALF = 10 // half a wavelength, in px: a gentle swell, one crest every 20px
const AMPLITUDE = 1.75 // px either side of the centre line: 3.5px crest to trough
const STROKE = 1.5
const WIDTH = 1600 // wider than any transcript column; a multiple of 2 × HALF so both ends are in phase
/** Light mode's brand accent (`brand-accent`, DESIGN.md): olive, since lime vanishes on bone. */
const OLIVE = '#526d28'

export type WaveTone = 'event' | 'mark'

/** The wave's colour: the brand accent at a quiet alpha for events, stronger for the "Where you left off" mark. */
export function waveColor(t: Theme, tone: WaveTone = 'event'): string {
  const dark = t.variant === 'dark'
  return alpha(dark ? KOKO_COLORS.lime : OLIVE, tone === 'mark' ? (dark ? 0.8 : 0.7) : (dark ? 0.36 : 0.45))
}

/** A wave that starts at the label: at x = 0 for the right side, at x = WIDTH (drawn leftwards) for the left. */
function waveSource(fromRight: boolean): string {
  const mid = HEIGHT / 2
  // A quadratic's peak reaches halfway to its control point, so the control sits twice the amplitude out.
  const control = 2 * AMPLITUDE
  const dir = fromRight ? -1 : 1
  let d = `M${fromRight ? WIDTH : 0} ${mid} q${dir * HALF / 2} ${-control} ${dir * HALF} 0`
  for (let x = HALF; x < WIDTH; x += HALF) d += ` t${dir * HALF} 0`
  return `<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 ${WIDTH} ${HEIGHT}" fill="none" stroke="currentColor" stroke-width="${STROKE}" stroke-linecap="round" stroke-linejoin="round"><path d="${d}"/></svg>`
}

const LEFT = waveSource(true)
const RIGHT = waveSource(false)

export function WavyLine({ side, transform, tone = 'event' }: { side: 'left' | 'right'; transform?: PaintTransformProps; tone?: WaveTone }) {
  const t = useTheme()
  return (
    <div paintTransform={transform} style={{ position: 'relative', height: HEIGHT, minWidth: 24, flexGrow: 1, flexBasis: 0, overflow: 'hidden', pointerEvents: 'none' }}>
      <div style={{ position: 'absolute', top: 0, ...(side === 'left' ? { right: 0 } : { left: 0 }), width: WIDTH, height: HEIGHT }}>
        <svg source={side === 'left' ? LEFT : RIGHT} style={{ width: WIDTH, height: HEIGHT, color: waveColor(t, tone) }} />
      </div>
    </div>
  )
}

/** The row's entrance, decided once on mount: the waves draw out from the label while the label rises in. */
export function useWaveArrival(fresh: boolean) {
  return useMemo(() => fresh ? { left: lineEnterTransform([1, 0.5]), label: enterTransform('label'), right: lineEnterTransform([0, 0.5]) } : null, [fresh])
}

// ---- the ticket: an open event row and its card as one piece ----
// Opened, a row's waves become the top edge of its card: the sides drop from the waves' ends, the label sits in the notch
// between them, and the card hangs below with square top corners and a rounded foot, like a ticket torn along the wave.

const TICKET_RADIUS = 12

// The ticket is an outline with no fill: the label sits on the wave's line, so any fill starting there would cut
// through the label text.

/** The ticket's top: the two sides dropping from the waves' ends. Render first inside the open row's label line (which
 *  must be `position: relative`). */
export function TicketTop({ open }: { open: boolean }) {
  const t = useTheme()
  const fade = useMemo(() => fadeTransform(), [])
  if (!open) return null
  return (
    <div paintTransform={fade} style={{ position: 'absolute', left: 0, right: 0, top: WAVE_LABEL_HEIGHT / 2, bottom: 0, borderLeftWidth: 1, borderRightWidth: 1, borderColor: t.border, pointerEvents: 'none' }} />
  )
}

/** The card under an open row: no top edge (the waves are its edge), square top corners, rounded foot. */
export function useTicketBody() {
  const t = useTheme()
  return useMemo(() => ({
    display: 'flex', flexDirection: 'column', padding: 12, paddingTop: 10,
    borderColor: t.border, borderTopWidth: 0, borderLeftWidth: 1, borderRightWidth: 1, borderBottomWidth: 1,
    borderTopLeftRadius: 0, borderTopRightRadius: 0, borderBottomLeftRadius: TICKET_RADIUS, borderBottomRightRadius: TICKET_RADIUS,
  } as const), [t.border])
}

/** The label slot, with the hover hint (when and who, `eventLines.ts` `eventHint`) when there is one. */
function LabelSlot({ hint, transform, children }: { hint?: string; transform?: PaintTransformProps; children: ReactNode }) {
  const slot = (
    <div paintTransform={transform} style={{ display: 'flex', alignItems: 'center', gap: 6, height: WAVE_LABEL_HEIGHT, paddingLeft: 8, paddingRight: 8, flexShrink: 1, minWidth: 0 }}>
      {children}
    </div>
  )
  return hint ? <Tip label={hint} side="top" rootStyle={{ flexShrink: 1, minWidth: 0 }}>{slot}</Tip> : slot
}

/** The row itself: waves either side, `children` in the label slot. For rows with no card below them. */
export function WavyRow({ testId, ariaLabel, role = 'separator', fresh, tone, hint, children }: { testId: string; ariaLabel: string; role?: 'separator' | 'status'; fresh: boolean; tone?: WaveTone; hint?: string; children: ReactNode }) {
  const arrival = useWaveArrival(fresh)
  return (
    <div testId={testId} role={role} aria-label={ariaLabel} style={{ display: 'flex', alignItems: 'center', gap: 12, paddingTop: WAVE_ROW_GAP, paddingBottom: WAVE_ROW_GAP, minWidth: 0 }}>
      <WavyLine side="left" transform={arrival?.left} tone={tone} />
      <LabelSlot hint={hint} transform={arrival?.label}>{children}</LabelSlot>
      <WavyLine side="right" transform={arrival?.right} tone={tone} />
    </div>
  )
}

/** A row that opens into a ticket: the label is a toggle with a chevron, and `panel` hangs below it when open. */
export function WavyTicket({ testId, ariaLabel, fresh, hint, open, onToggle, icon, text, panel }: {
  testId: string
  ariaLabel: string
  fresh: boolean
  hint?: string
  open: boolean
  onToggle: () => void
  icon?: ReactNode
  text: string
  panel: ReactNode
}) {
  const t = useTheme()
  const ticket = useTicketBody()
  const arrival = useWaveArrival(fresh)
  const toggle = (
    <div
      testId={`${testId}-toggle`}
      role="button"
      tabIndex={0}
      aria-label={ariaLabel}
      aria-expanded={open}
      onClick={onToggle}
      onKeyDown={(e) => { if (e.key === 'enter' || e.key === 'space') onToggle() }}
      style={{ display: 'flex', alignItems: 'center', gap: 6, paddingLeft: 8, paddingRight: 8, paddingTop: 3, paddingBottom: 3, borderRadius: 7, minWidth: 0, cursor: 'pointer', hover: { backgroundColor: t.hover } }}
    >
      {icon}
      <Label color={muted(t)} size={12} lineHeight={16} truncate style={{ flexShrink: 1, minWidth: 0, hover: { color: t.text } }}>{text}</Label>
      <Chevron open={open} size={12} color={muted(t, 0.7)} />
    </div>
  )
  return (
    <div testId={testId} style={{ display: 'flex', flexDirection: 'column', paddingTop: WAVE_ROW_GAP, paddingBottom: WAVE_ROW_GAP }}>
      <div style={{ position: 'relative', display: 'flex', alignItems: 'center', gap: 12, height: WAVE_LABEL_HEIGHT }}>
        <TicketTop open={open} />
        <WavyLine side="left" transform={arrival?.left} />
        <div paintTransform={arrival?.label} style={{ display: 'flex', alignItems: 'center', flexShrink: 1, minWidth: 0 }}>
          {hint ? <Tip label={hint} side="top" rootStyle={{ flexShrink: 1, minWidth: 0 }}>{toggle}</Tip> : toggle}
        </div>
        <WavyLine side="right" transform={arrival?.right} />
      </div>
      <Collapse open={open} testId={`${testId}-panel`}>
        <div style={ticket}>{panel}</div>
      </Collapse>
    </div>
  )
}
