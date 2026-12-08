import { useLoopRunning, useLoopVisibility } from '../native/loop-visibility.ts'
import { ISLAND, NATIVE_PAINT_ANIMATIONS, useLoaderStep } from '../MatrixLoader.tsx'
import { motion } from '@gpuix/react'
import type { TaskPriority, TaskStatus } from '../../../../packages/koko-client/src/types.ts'
import { EASE_OUT, ink, REDUCED_MOTION, useTheme } from '../ui.tsx'
import { useNav } from '../nav/store.ts'
import { Icon } from '../icons.tsx'
import { SwapOnChange } from '../motion/kit.tsx'
import { N } from '../nav/glyphs.ts'
import { Checkbox } from '../kit/Checkbox.tsx'

// Paths mirror desktop TaskGlyphs.tsx; SVG is the native renderer's single node.
const wrap = (body: string) => `<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 14 14">${body}</svg>`
/** The status glyph as SVG source and its color, for native text (editor task references). */
export function statusGlyphSource(status: TaskStatus, t: ReturnType<typeof useTheme>): { svg: string; color: string } {
  const color = status === 'running' ? t.taskRun : status === 'needs_review' ? t.taskReview : status === 'done' ? t.taskDone : status === 'canceled' ? ink(t, t.variant === 'dark' ? 0.22 : 0.2) : t.textTertiary
  const ring = `<circle cx="7" cy="7" r="5.75" fill="none" stroke="currentColor" stroke-width="1.5" ${status === 'inbox' ? 'stroke-dasharray="1.45 1.56"' : ''}/>`
  const body = status === 'done'
    ? '<defs><mask id="check"><rect width="14" height="14" fill="white"/><path d="M4.4 7.2 6.2 9 9.7 5.2" fill="none" stroke="black" stroke-width="1.6" stroke-linecap="round" stroke-linejoin="round"/></mask></defs><circle cx="7" cy="7" r="6.5" fill="currentColor" mask="url(#check)"/>'
    : status === 'canceled'
      ? '<defs><mask id="cross"><rect width="14" height="14" fill="white"/><path d="M5 5l4 4M9 5 5 9" stroke="black" stroke-width="1.5" stroke-linecap="round"/></mask></defs><circle cx="7" cy="7" r="6.5" fill="currentColor" mask="url(#cross)"/>'
      : `${ring}${status === 'running' ? '<path d="M7 7V3.6A3.4 3.4 0 0 1 7 10.4Z" fill="currentColor"/>' : status === 'needs_review' ? '<path d="M7 7V3.6A3.4 3.4 0 1 1 3.6 7Z" fill="currentColor"/>' : ''}`
  return { svg: wrap(body), color }
}
/**
 * The status glyph. When a task's status changes (todo → running → done) the old glyph leaves while the new one scales in
 * (`t-icon-swap`, `Swap kind="icon"`); a glyph that mounts, such as a recycled virtual row, paints plainly. The monochrome
 * sidebar filter glyphs never change, so they skip the wrapper.
 */
export function StatusGlyph({ status, mono = false }: { status: TaskStatus; mono?: boolean }) {
  if (mono) return <StatusGlyphBody status={status} mono />
  return <SwapOnChange kind="icon" active={status} style={{ width: 14, height: 14, flexShrink: 0 }}><StatusGlyphBody status={status} /></SwapOnChange>
}
function StatusGlyphBody({ status, mono = false }: { status: TaskStatus; mono?: boolean }) {
  const t = useTheme()
  const color = mono
    ? t.textSecondary
    : status === 'running'
      ? t.taskRun
      : status === 'needs_review'
        ? t.taskReview
        : status === 'done'
          ? t.taskDone
          : status === 'canceled'
            ? ink(t, t.variant === 'dark' ? 0.22 : 0.2)
            : t.textTertiary
  const ring = `<circle cx="7" cy="7" r="5.75" fill="none" stroke="currentColor" stroke-width="1.5" ${status === 'inbox' ? 'stroke-dasharray="1.45 1.56"' : ''}/>`
  const body =
    status === 'done'
      ? mono
        ? `${ring}<path d="M4.6 7.1 6.3 8.8 9.5 5.4" fill="none" stroke="currentColor" stroke-width="1.5" stroke-linecap="round" stroke-linejoin="round"/>`
        : ' <defs><mask id="check"><rect width="14" height="14" fill="white"/><path d="M4.4 7.2 6.2 9 9.7 5.2" fill="none" stroke="black" stroke-width="1.6" stroke-linecap="round" stroke-linejoin="round"/></mask></defs><circle cx="7" cy="7" r="6.5" fill="currentColor" mask="url(#check)"/>'
      : status === 'canceled'
        ? '<defs><mask id="cross"><rect width="14" height="14" fill="white"/><path d="M5 5l4 4M9 5 5 9" stroke="black" stroke-width="1.5" stroke-linecap="round"/></mask></defs><circle cx="7" cy="7" r="6.5" fill="currentColor" mask="url(#cross)"/>'
        : `${ring}${status === 'running' ? '<path d="M7 7V3.6A3.4 3.4 0 0 1 7 10.4Z" fill="currentColor"/>' : status === 'needs_review' ? '<path d="M7 7V3.6A3.4 3.4 0 1 1 3.6 7Z" fill="currentColor"/>' : ''}`
  if (status === 'running' && !mono) return NATIVE_PAINT_ANIMATIONS ? <RunningGlyph ring={wrap(ring)} color={color} /> : <LegacyRunningGlyph source={wrap(body)} color={color} />
  return <svg source={wrap(body)} style={{ width: 14, height: 14, color, flexShrink: 0, pointerEvents: 'none' }} />
}
/** `color` tints every priority (an attached task's chip); otherwise urgent is red and the rest are tertiary ink. */
export function PriorityGlyph({ priority, color }: { priority: TaskPriority; color?: string }) {
  const t = useTheme()
  const body =
    priority === 0
      ? '<g fill="currentColor" opacity=".55"><rect x="1.5" y="6.25" width="2.6" height="1.5" rx=".75"/><rect x="5.7" y="6.25" width="2.6" height="1.5" rx=".75"/><rect x="9.9" y="6.25" width="2.6" height="1.5" rx=".75"/></g>'
      : priority === 1
        ? '<defs><mask id="urgent"><rect width="14" height="14" fill="white"/><path d="M7 3.9v3.6" stroke="black" stroke-width="1.6" stroke-linecap="round"/><circle cx="7" cy="9.9" r=".95" fill="black"/></mask></defs><rect x="1" y="1" width="12" height="12" rx="3" fill="currentColor" mask="url(#urgent)"/>'
        : [4, 7, 10]
            .map(
              (h, i) =>
                `<rect x="${1.5 + i * 4.25}" y="${12 - h}" width="2.5" height="${h}" rx=".8" fill="currentColor" opacity="${i < 5 - priority ? 1 : 0.3}"/>`,
            )
            .join('')
  return (
    <svg
      source={wrap(body)}
      style={{ width: 14, height: 14, color: color ?? (priority === 1 ? t.taskUrgent : t.textTertiary), pointerEvents: 'none' }}
    />
  )
}
// A board card wraps its checkbox, and the card's press handler starts a task drag, so the checkbox's own click can be lost
// and the card would open the task instead. The card asks `pressedCheck` from its mouse-down (the same dispatch, a few ms
// later) and then picks the task itself unless `checkHandledClick` says the checkbox already did.
let checkDownAt = -Infinity
let checkClickAt = -Infinity
export function pressedCheck() {
  const hit = performance.now() - checkDownAt < 50
  checkDownAt = -Infinity
  return hit
}
export function checkHandledClick() {
  const hit = performance.now() - checkClickAt < 100
  checkClickAt = -Infinity
  return hit
}
/**
 * The selection checkbox (the kit `Checkbox`, neutral tone) in a 26 x 30 hit area. `onClick` gets whether Shift was held (a click or
 * Shift+Space on the box): it extends the selection as a range (`pickTask`). The box and its padding both select; whichever gets the
 * click first handles it, the other sees `checkClickAt` and leaves it.
 */
export function SelectBox({ checked, onClick, testId }: { checked: boolean; onClick: (shift: boolean) => void; testId?: string }) {
  return (
    <div
      onMouseDown={() => { checkDownAt = performance.now() }}
      onClick={(e) => {
        if (performance.now() - checkClickAt < 50) return
        checkClickAt = performance.now()
        onClick(!!e.modifiers?.shift)
      }}
      style={{ width: 26, height: 30, display: 'flex', alignItems: 'center', cursor: 'pointer' }}
    >
      <Checkbox
        testId={testId}
        tone="neutral"
        aria-label="Select task"
        checked={checked}
        onCheckedChange={(_, { shift }) => {
          if (performance.now() - checkClickAt < 50) return
          checkClickAt = performance.now()
          onClick(shift)
        }}
      />
    </div>
  )
}

function RunningGlyph({ ring, color }: { ring: string; color: string }) {
  return <RunningPaint ring={ring} color={color} opacity={1} />
}
function LegacyRunningGlyph({ source, color }: { source: string; color: string }) {
  const loop = useLoopVisibility(!REDUCED_MOTION)
  const step = useLoaderStep(loop.visible)
  const opacity = REDUCED_MOTION ? 1 : .55 + .45 * (1 - Math.cos(step * Math.PI / 4)) / 2
  return <div ref={loop.ref} testId="task-running-glyph" {...ISLAND} style={{ width: 14, height: 14, flexShrink: 0, pointerEvents: 'none' }}><svg source={source} style={{ width: 14, height: 14, color, opacity, pointerEvents: 'none' }} /></div>
}
function RunningPaint({ ring, color, opacity }: { ring: string; color: string; opacity: number }) {
  const loop = useLoopRunning(!REDUCED_MOTION)
  return <div ref={loop.ref} testId="task-running-glyph" {...ISLAND} style={{ width: 14, height: 14, flexShrink: 0, pointerEvents: 'none',position:'relative' }}>
    <svg source={ring} style={{width:14,height:14,color,pointerEvents:'none'}}/>
    <svg {...(NATIVE_PAINT_ANIMATIONS && loop.running ? {paintAnimation:{kind:'breathe',cycleMs:3200}} : {})} source={wrap('<path d="M7 7V3.6A3.4 3.4 0 0 1 7 10.4Z" fill="currentColor"/>')} style={{position:'absolute',left:0,top:0,width:14,height:14,color,opacity,pointerEvents:'none'}}/>
  </div>
}
