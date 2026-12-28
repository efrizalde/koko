// Thread panel motion (`views/Sidebar.tsx`, `lib/kit/disclosureMotion.ts`,
// `styles/motion.css` `.t-reveal`, `styles/subagents.css` `.sa-side-row`) on the
// kit's tokens. Every piece is a short native tween: nothing runs per frame in JS
// and nothing loops.
import { motion, useGpuix, type MotionTransition, type PublicInstance, type StyleDesc } from '@gpuix/react'
import type { PaintTransformProps } from '@gpuix/native/host'
import { useEffect, useRef, useState, type ReactNode } from 'react'
import { PATCHED_NATIVE } from '../native/local-build.ts'
import { PaintTranslate } from '../drag/PaintTranslate.tsx'
import { DISTANCE, DURATION, EASE, SwapOnChange } from '../motion/kit.tsx'
import { EXIT, Presence } from '../motion/Presence.tsx'
import { Label, REDUCED_MOTION } from '../ui.tsx'
import type { Row } from './model.ts'

const tween = (duration: number, ease: readonly [number, number, number, number]) => ({ duration, ease: [...ease] as [number, number, number, number] })

// Include the outline in disclosure motion, sparse layout and project dragging.
const frameTop = { paddingTop: 2 }
const frameBottom = { paddingBottom: 3, borderBottomWidth: 1, borderBottomLeftRadius: 12, borderBottomRightRadius: 12 }
export const threadFrames = {
  first: frameTop,
  middle: {},
  last: frameBottom,
  only: { ...frameTop, ...frameBottom },
}
const topSpace = frameTop.paddingTop
const bottomSpace = frameBottom.paddingBottom + frameBottom.borderBottomWidth
const frameSpace = { first: topSpace, middle: 0, last: bottomSpace, only: topSpace + bottomSpace }

/** Each row's height in the list, padding included (rows.tsx). Null: not known. */
export function rowHeight(row: Row): number | null {
  switch (row.kind) {
    case 'project':
    case 'section':
      return row.first ? 28 : 40
    case 'thread':
    case 'more':
    case 'no-threads':
    case 'older':
    case 'worktree':
    case 'snoozed':
    case 'archived':
    case 'child':
      return (row.kind === 'child' ? 32 : row.kind === 'thread' && row.activityProject !== undefined ? 48 : 30) + (row.frame ? frameSpace[row.frame] : 0)
    case 'recents':
      return 40
    case 'message':
    case 'empty-space':
    case 'gone-copy':
      return null
  }
}

/** `t-reveal` in: opacity 0 → 1 and a 4px slide in from the right over 150 ms ease-out (opacity only under Reduce Motion). */
function revealEnter(slide: boolean): PaintTransformProps | undefined {
  if (!PATCHED_NATIVE) return undefined
  const ease = [...EASE.out] as [number, number, number, number]
  if (REDUCED_MOTION || !slide) return { initial: { opacity: 0 }, animate: { opacity: 1 }, transition: { duration: DURATION.quick, ease } }
  return { initial: { opacity: 0, translateX: DISTANCE.micro }, animate: { opacity: 1, translateX: 0 }, transition: { duration: DURATION.quick, ease } }
}

/**
 * `.t-reveal`: hover-revealed row actions fade in and slide 4px from the right over `--duration-quick` ease-out, and fade out over
 * 100 ms when the pointer leaves (`Presence` keeps them mounted, non-interactive, for the exit while the resting glyph fades back
 * in over them). `show` is the row's hover; the controls stay mounted for the row's life, so a row's hover never remounts them.
 * `still` mounts them already shown without the entrance (an active filter pins its toolbar on screen). Paint-only: no layout or
 * render per frame.
 */
export function Reveal({ show, children, slide = true, still = false }: { show: boolean; children: ReactNode; slide?: boolean; still?: boolean }) {
  return (
    <Presence show={show} enter={still ? undefined : revealEnter(slide)} exit={EXIT.reveal} style={{ flexDirection: 'row', alignItems: 'center', position: 'relative' }}>
      {children}
    </Presence>
  )
}

/**
 * The resting glyph coming back after a hover (`HOVER_HIDE_THREAD`'s `transition-opacity`, 150 ms). `play={false}` on the row's
 * first paint. Paint-only.
 */
export function FadeBack({ children, play, style, testId }: { children: ReactNode; play: boolean; style?: StyleDesc; testId?: string }) {
  const base = { display: 'flex', alignItems: 'center', justifyContent: 'center', ...style } as const
  if (!play || !PATCHED_NATIVE) return <div testId={testId} style={base}>{children}</div>
  return (
    <div
      testId={testId}
      paintTransform={{ initial: { opacity: 0 }, animate: { opacity: 1 }, transition: { duration: DURATION.quick, ease: [...EASE.out] } }}
      style={base}
    >
      {children}
    </div>
  )
}

/**
 * `TextSwap` on a row title: a new title (a rename, the agent's first title) rises in from 4px below with a 2px blur over 250 ms
 * smooth-out while the old one leaves up and out over 150 ms. The first paint shows it plainly.
 */
export function TitleSwap({ text, children }: { text: string; children: ReactNode }) {
  return (
    <SwapOnChange
      active={text}
      style={{ flexGrow: 1, minWidth: 0, justifyContent: 'flex-start', alignItems: 'center', pointerEvents: 'none', userSelect: 'none' }}
      innerStyle={{ flexGrow: 1, minWidth: 0, justifyContent: 'flex-start' }}
      leavingStyle={{ right: 0 }}
    >
      {children}
    </SwapOnChange>
  )
}

/**
 * Paint-only cross-reveal for Activity View Line 2 (`cue` <-> `project` on hover or focus).
 * Both layers stay stably mounted so hovering never unmounts a hit-tested child under the
 * pointer (which would cause GPUI hover-reconciliation flicker). Uses zero blur and pure
 * GPU `paintTransform` (`opacity` + 3 px vertical glide, collapsing to opacity-only under
 * Reduce Motion), retargeting smoothly mid-flight.
 */
export function SubtitleSwap({
  showSecondary,
  primary,
  secondary,
}: {
  showSecondary: boolean
  primary: ReactNode
  secondary: ReactNode
}) {
  const mounted = useRef(false)
  const initialRef = useRef(showSecondary)
  if (showSecondary !== initialRef.current) mounted.current = true
  const animate = PATCHED_NATIVE && mounted.current
  const dy = REDUCED_MOTION ? 0 : 3
  const primaryTransform: PaintTransformProps | undefined = PATCHED_NATIVE
    ? {
        initial: false,
        animate: { opacity: showSecondary ? 0 : 1, translateY: showSecondary ? -dy : 0 },
        transition: animate ? tween(showSecondary ? 0.11 : 0.16, showSecondary ? EASE.out : EASE.smoothOut) : { duration: 0, ease: [0, 0, 1, 1] },
        retain: true,
      }
    : undefined
  const secondaryTransform: PaintTransformProps | undefined = PATCHED_NATIVE
    ? {
        initial: false,
        animate: { opacity: showSecondary ? 1 : 0, translateY: showSecondary ? 0 : dy },
        transition: animate ? tween(showSecondary ? 0.16 : 0.11, showSecondary ? EASE.smoothOut : EASE.out) : { duration: 0, ease: [0, 0, 1, 1] },
        retain: true,
      }
    : undefined

  return (
    <div style={{ position: 'relative', display: 'flex', alignItems: 'center', flexGrow: 1, minWidth: 0, height: 18, overflow: 'hidden' }}>
      <div
        paintTransform={primaryTransform}
        style={{
          position: 'absolute',
          left: 0,
          right: 0,
          top: 0,
          bottom: 0,
          display: 'flex',
          alignItems: 'center',
          gap: 4,
          ...(!PATCHED_NATIVE ? { opacity: showSecondary ? 0 : 1 } : {}),
          pointerEvents: 'none',
        }}
      >
        {primary}
      </div>
      <div
        paintTransform={secondaryTransform}
        style={{
          position: 'absolute',
          left: 0,
          right: 0,
          top: 0,
          bottom: 0,
          display: 'flex',
          alignItems: 'center',
          gap: 4,
          ...(!PATCHED_NATIVE ? { opacity: showSecondary ? 1 : 0 } : {}),
        }}
      >
        {secondary}
      </div>
    </div>
  )
}

/** `lib/kit/marquee.ts`: pixels per second the label travels and the shortest pan. */
const MARQUEE_SPEED = 28
const MARQUEE_MIN_MS = 900
/** `.t-marquee` hover: the pan starts 350 ms after the pointer arrives (`transform … linear 350ms`). */
const MARQUEE_DELAY_MS = 350
/** The row's trailing padding settles in 150 ms; `primeMarquee` measures again at 180 ms, inside the delay. */
const MARQUEE_MEASURE_MS = 190
/** `transform var(--duration-slow) var(--ease-out)`: the pan back. */
const MARQUEE_BACK = 0.4
/** How long the tail stays in view before the title pans home again. */
const MARQUEE_HOLD_MS = 900

/**
 * `.t-marquee` + `primeMarquee` (`lib/kit/marquee.ts`, `styles/motion.css`): a truncated row title pans to show its tail
 * while the row is hovered (after 350 ms, at a steady 28 px/s, at least 900 ms), then pans back over 400 ms.
 * At rest it is the plain ellipsised label. Hovered, the ellipsis goes at once and the text is clipped at the label's edge
 * (CSS: `text-overflow: clip`), then the pan runs as one native `left` tween: no JS runs per frame. Titles that fit never
 * move. Reduce Motion: no transition, the tail is shown immediately (`.t-marquee > span { transition: none }`).
 */
export function MarqueeLabel({ hover, text, color, lineHeight = 20 }: { hover: boolean; text: string; color: string; lineHeight?: number }) {
  const { renderer } = useGpuix()
  const box = useRef<PublicInstance | null>(null)
  const inner = useRef<PublicInstance | null>(null)
  const [overflow, setOverflow] = useState(0)
  // 'rest': the ellipsised label. 'live': hovered. 'back': panning home, then the ellipsis returns.
  const [phase, setPhase] = useState<'rest' | 'live' | 'back'>('rest')
  if (hover && phase !== 'live') setPhase('live')
  // The pan shows the tail once, holds, and comes home while the pointer stays: a hovered title never stays cut at its start.
  const [homeAgain, setHomeAgain] = useState(false)
  if (!hover && homeAgain) setHomeAgain(false)
  useEffect(() => {
    if (!hover) return
    const timer = setTimeout(() => {
      const w = box.current ? renderer?.getElementBounds?.(box.current.id)?.width : undefined
      const t = inner.current ? renderer?.getElementBounds?.(inner.current.id)?.width : undefined
      if (w == null || t == null) return
      const hidden = Math.max(0, t - w)
      setOverflow(hidden > 0.5 ? hidden : 0)
    }, REDUCED_MOTION ? 16 : MARQUEE_MEASURE_MS)
    return () => clearTimeout(timer)
  }, [hover, text, renderer])
  useEffect(() => {
    if (hover || phase !== 'live') return
    // Nothing panned (the title fits, or the pointer left before the pan): the ellipsis returns at once.
    if (overflow === 0 || REDUCED_MOTION) {
      setPhase('rest')
      setOverflow(0)
      return
    }
    setPhase('back')
    const timer = setTimeout(() => {
      setPhase('rest')
      setOverflow(0)
    }, MARQUEE_BACK * 1000 + 40)
    return () => clearTimeout(timer)
  }, [hover, phase, overflow])
  const duration = Math.max(MARQUEE_MIN_MS, Math.round((overflow / MARQUEE_SPEED) * 1000)) / 1000
  useEffect(() => {
    if (!hover || overflow === 0 || REDUCED_MOTION) return
    const timer = setTimeout(() => setHomeAgain(true), (MARQUEE_DELAY_MS - MARQUEE_MEASURE_MS) + duration * 1000 + MARQUEE_HOLD_MS)
    return () => clearTimeout(timer)
  }, [hover, overflow, duration])
  if (phase === 'rest') {
    return (
      <Label color={color} lineHeight={lineHeight} truncate style={{ flexGrow: 1, pointerEvents: 'none', userSelect: 'none' }}>
        {text}
      </Label>
    )
  }
  const panning = hover && overflow > 0 && !homeAgain
  return (
    <div ref={box} style={{ display: 'flex', flexGrow: 1, minWidth: 0, height: lineHeight, overflow: 'hidden', pointerEvents: 'none', userSelect: 'none' }}>
      <Pan
        to={panning ? -overflow : 0}
        transition={panning ? (REDUCED_MOTION ? { duration: 0 } : { duration, ease: [0, 0, 1, 1], delay: (MARQUEE_DELAY_MS - MARQUEE_MEASURE_MS) / 1000 }) : { duration: REDUCED_MOTION ? 0 : MARQUEE_BACK, ease: [...EASE.out] as [number, number, number, number] }}
      >
        <div ref={inner} style={{ display: 'flex', flexShrink: 0 }}>
          <Label color={color} lineHeight={lineHeight} style={{ whiteSpace: 'nowrap', flexShrink: 0 }}>
            {text}
          </Label>
        </div>
      </Pan>
    </div>
  )
}

/**
 * The marquee's pan: a paint-only translation of the retained label (`paintTranslate`), so a seconds-long pan re-renders
 * nothing per frame; the stock addon keeps the `left` layout tween.
 */
function Pan({ to, transition, children }: { to: number; transition: MotionTransition; children: ReactNode }) {
  const style = { display: 'flex', position: 'relative', flexShrink: 0 } as const
  if (!PATCHED_NATIVE) return <motion.div initial={false} animate={{ left: to }} transition={transition} style={style}>{children}</motion.div>
  return <PaintTranslate animate={{ translateX: to }} transition={transition} style={style}>{children}</PaintTranslate>
}

/**
 * The room the revealed actions need at a row's trailing edge (the desktop's `transition-[padding] duration-150`). It changes at
 * once: a width tween re-laid out and re-rendered the whole sidebar list on every frame of every hover (~10 renders, 7-13 ms
 * each), and the actions' own fade (`Reveal`) covers the title's new edge.
 */
export function PadTween({ width, cancelGap = 0 }: { width: number; /** The parent's flex gap, cancelled so 0 adds nothing. */ cancelGap?: number }) {
  return <div style={{ flexShrink: 0, width, height: 1, marginLeft: -cancelGap }} />
}

/**
 * `.sa-side-row[data-leaving]`: a finished subagent row rises 4px, fades and
 * collapses over 200 ms ease-out, then `onDone` removes it. Reduce Motion:
 * a 120 ms fade only.
 */
export function Leave({ height, onDone, children }: { height: number; onDone: () => void; children: ReactNode }) {
  if (REDUCED_MOTION)
    return (
      <motion.div initial={{ opacity: 1 }} animate={{ opacity: 0 }} transition={tween(0.12, EASE.out)} onMotionComplete={onDone} style={{ display: 'flex', flexDirection: 'column' }}>
        {children}
      </motion.div>
    )
  return (
    <motion.div
      initial={{ height, opacity: 1 }}
      animate={{ height: 0, opacity: 0 }}
      transition={tween(0.2, EASE.out)}
      onMotionComplete={onDone}
      style={{ display: 'flex', flexDirection: 'column', overflow: 'hidden', flexShrink: 0 }}
    >
      <motion.div
        initial={{ top: 0 }}
        animate={{ top: -DISTANCE.micro }}
        transition={tween(0.2, EASE.out)}
        style={{ display: 'flex', flexDirection: 'column', position: 'relative', flexShrink: 0 }}
      >
        {children}
      </motion.div>
    </motion.div>
  )
}

// ---- which rows a list change animates ----

/** Set by a disclosure toggle; newly revealed rows can rise even for old threads. */
let disclosureAt = -Infinity
export function markDisclosure() {
  disclosureAt = performance.now()
}
function takeDisclosure(): boolean {
  const recent = performance.now() - disclosureAt < 500
  disclosureAt = -Infinity
  return recent
}

const FRESH_MS = 3000

/** A thread row for a thread created or touched just now (`fresh` in `ThreadRow`). */
function isFresh(row: Row, now: number) {
  if (row.kind === 'thread') return now - Date.parse(row.thread.updated_at) < FRESH_MS
  if (row.kind === 'child') {
    const started = (row.thread.subagent ?? row.thread.delegation)?.started_at
    return !!started && now - Date.parse(started) < FRESH_MS
  }
  return false
}

/** Animate first mounts without changing virtual list geometry during the tween. */
export function arrivingRows(prev: readonly Row[], next: readonly Row[]): string[] {
  const disclosure = takeDisclosure()
  if (REDUCED_MOTION || (prev.length === next.length && next.every((row, i) => row.key === prev[i]!.key))) return []
  const prevKeys = new Set(prev.map(row => row.key))
  const now = Date.now()
  return next.filter(row => (row.kind === 'thread' || row.kind === 'child') && !prevKeys.has(row.key) && (disclosure || isFresh(row, now))).map(row => row.key)
}
