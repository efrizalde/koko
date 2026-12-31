// The running turn's checklist above the composer: one line naming the step in hand and how many are done, opening to every
// step. It lives in the request stack's surface beside the activity tray, stays closed until the reader opens it, and leaves
// with the turn; the thread details' Tasks section keeps the plan afterwards. The plan is read by
// `packages/koko-client/src/plan.ts`.
//
// Motion: the line swaps as the step changes, a step that finishes cross-swaps its glyph and settles to the quieter ink, and
// the list opens with `Collapse` (a keyboard toggle is instant). All of it is paint-only apart from the fold.
import { useGpuix, type PublicInstance } from '@gpuix/react'
import { memo, useEffect, useRef, useState } from 'react'
import { planProgress, planStepLabel, type PlanStep } from '../../../../packages/koko-client/src/plan.ts'
import { Dim } from '../composer/motion.tsx'
import { useControls } from '../kit/controls.ts'
import { Chevron } from '../motion/Chevron.tsx'
import { Collapse, SwapOnChange } from '../motion/kit.tsx'
import { observeElementBounds, type LayoutRect } from '../native/layout.ts'
import { EDGE_FADE } from '../native/local-build.ts'
import { StatusGlyph } from '../tasks/Glyphs.tsx'
import { T } from '../transcript/glyphs.ts'
import { useApp } from '../state.ts'
import { ink, Label, useTheme } from '../ui.tsx'
import { planAllDoneLine, planStripKey, planStripLine } from './planStripSpoken.ts'
import { usePlanStripSpoken } from './usePlanStripSpoken.ts'

/** A one-line step. The list shows seven and a half before it scrolls, so a cut row says it goes on. */
const ROW = 28
const LIST_MAX = ROW * 7.5
const FADE = 16
/** The reader's open/closed choice per thread, for this session. */
const chosen = new Map<string, boolean>()

export const PlanStrip = memo(function PlanStrip({ threadId, turnId, steps }: { threadId: string; turnId: string; steps: readonly PlanStep[] }) {
  const t = useTheme()
  const c = useControls()
  const [open, setOpen] = useState(() => chosen.get(threadId) ?? false)
  const [keyboard, setKeyboard] = useState(false)
  const { done, total, current } = planProgress(steps)
  const machineId = useApp((s) => s.selectedMachineId)
  const spoken = usePlanStripSpoken(planStripKey(threadId, turnId, machineId ?? undefined), planStripLine(steps))
  const toggle = (viaKeyboard: boolean) => { chosen.set(threadId, !open); setKeyboard(viaKeyboard); setOpen(!open) }
  const line = open ? 'Tasks' : current ? planStepLabel(current) : planAllDoneLine(total)
  const list = <PlanList steps={steps} current={current} />
  return (
    <div testId="plan-strip" style={{ display: 'flex', flexDirection: 'column', minWidth: 0, position: 'relative' }}>
      <div testId="plan-strip-announcer" role="status" aria-live="polite" aria-label={spoken} style={{ position: 'absolute', left: 0, top: 0, width: 1, height: 1, opacity: 0, pointerEvents: 'none' }} />
      <div
        testId="plan-toggle"
        role="button"
        tabIndex={0}
        aria-expanded={open}
        aria-label={`Tasks, ${done} of ${total} done. ${current ? `${current.status === 'running' ? 'Now' : 'Next'}: ${planStepLabel(current)}. ` : ''}${open ? 'Hide' : 'Show'} all`}
        onClick={() => toggle(false)}
        onKeyDown={e => { if (e.key === 'enter' || e.key === 'space') { e.preventDefault(); toggle(true) } }}
        style={{
          display: 'flex', alignItems: 'center', gap: 8, height: 28, margin: 4, paddingLeft: 10, paddingRight: 8, borderRadius: 8, minWidth: 0, cursor: 'pointer',
          hover: { backgroundColor: c.ghost.hover }, active: { backgroundColor: c.ghost.press }, focusVisible: { outlineWidth: 2, outlineColor: c.focus, outlineOffset: 0 },
        }}
      >
        <div style={{ display: 'flex', alignItems: 'center', justifyContent: 'center', width: 16, height: 16, flexShrink: 0 }}>
          {current ? <ProgressRing done={done} total={total} /> : <StatusGlyph status="done" />}
        </div>
        <SwapOnChange active={line} style={{ justifyContent: 'flex-start', flexGrow: 1, flexShrink: 1, flexBasis: 0, minWidth: 0, overflow: 'hidden' }}>
          <Label color={t.text} size={13} lineHeight={18} weight={500} truncate>{line}</Label>
        </SwapOnChange>
        <Label color={t.textSecondary} size={12} lineHeight={16} style={{ flexShrink: 0, fontVariantNumeric: 'tabular-nums' } as never}>{`${done}/${total}`}</Label>
        <Chevron open={open} source={T.chevronDown} turn={180} size={12} color={t.textSecondary} />
      </div>
      {keyboard ? (open ? list : null) : <Collapse open={open}>{list}</Collapse>}
    </div>
  )
}, (a, b) => a.threadId === b.threadId && a.turnId === b.turnId && a.steps === b.steps)

function PlanList({ steps, current }: { steps: readonly PlanStep[]; current: PlanStep | null }) {
  const t = useTheme()
  const { renderer } = useGpuix()
  const list = useRef<PublicInstance | null>(null)
  const first = useRef<PublicInstance | null>(null)
  const last = useRef<PublicInstance | null>(null)
  const target = useRef<PublicInstance | null>(null)
  // Rows run out softly under an edge that hides more of them.
  const [edges, setEdges] = useState({ top: false, bottom: false })
  useEffect(() => {
    if (!renderer || !EDGE_FADE) return
    const rects: { list?: LayoutRect; first?: LayoutRect; last?: LayoutRect } = {}
    const watch = (key: keyof typeof rects, node: PublicInstance | null) => node ? observeElementBounds(renderer, node.id, event => {
      if (event.rect) rects[key] = event.rect
      if (!rects.list || !rects.first || !rects.last) return
      const next = { top: rects.first.y < rects.list.y - 0.5, bottom: rects.last.y + rects.last.height > rects.list.y + rects.list.height + 0.5 }
      setEdges(previous => previous.top === next.top && previous.bottom === next.bottom ? previous : next)
    }) : () => {}
    const stops = [watch('list', list.current), watch('first', first.current), watch('last', last.current)]
    return () => stops.forEach(stop => stop())
  }, [renderer, steps[0]?.id, steps.at(-1)?.id])
  const at = current ? steps.indexOf(current) : -1
  // A long list opens on the step in hand and follows it, with the next two in view.
  const follow = at < 0 ? -1 : Math.min(at + 2, steps.length - 1)
  useEffect(() => { if (target.current) renderer?.scrollIntoView?.(target.current.id) }, [renderer, follow])
  return (
    <div ref={list} testId="plan-list" role="list" aria-label="Tasks"
      {...(EDGE_FADE ? { edgeFade: { top: edges.top ? FADE : 0, bottom: edges.bottom ? FADE : 0 } } : {})}
      style={{ display: 'flex', flexDirection: 'column', maxHeight: LIST_MAX, overflowY: 'scroll', paddingLeft: 8, paddingRight: 8, paddingTop: 4, borderTopWidth: 1, borderColor: t.borderLight, marginBottom: 6 }}>
      {steps.map((step, i) => (
        <div key={step.id} ref={node => { if (i === 0) first.current = node; if (i === follow) target.current = node; if (i === steps.length - 1) last.current = node }} style={{ display: 'flex', flexDirection: 'column', flexShrink: 0 }}>
          <PlanRow step={step} />
        </div>
      ))}
    </div>
  )
}

const STATE = { pending: 'To do', running: 'Running', done: 'Done' } as const
function PlanRow({ step }: { step: PlanStep }) {
  const t = useTheme()
  const label = planStepLabel(step)
  return (
    <Dim dimmed={step.status === 'done'} level={0.6}>
      <div testId={`plan-step-${step.id}`} role="listitem" aria-label={`${STATE[step.status]}: ${label}`} style={{ display: 'flex', alignItems: 'flex-start', gap: 8, minHeight: ROW, minWidth: 0, paddingTop: 5, paddingBottom: 5, paddingLeft: 6, paddingRight: 6 }}>
        <div style={{ display: 'flex', alignItems: 'center', justifyContent: 'center', width: 16, height: 18, flexShrink: 0, opacity: step.status === 'pending' ? 0.6 : 1 }}>
          <StatusGlyph status={step.status === 'pending' ? 'todo' : step.status} />
        </div>
        <Label color={ink(t, step.status === 'pending' ? 0.7 : 0.88)} size={13} lineHeight={18} weight={step.status === 'running' ? 500 : 400} style={{ flexGrow: 1, flexShrink: 1, flexBasis: 0, minWidth: 0 }}>{label}</Label>
      </div>
    </Dim>
  )
}

/** How much of the plan is done, as an arc from twelve o'clock in the running ink. */
function ProgressRing({ done, total }: { done: number; total: number }) {
  const t = useTheme()
  const round = 2 * Math.PI * 5.75
  const arc = (round * done) / total
  const ring = (rest: string) => `<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 14 14"><circle cx="7" cy="7" r="5.75" fill="none" stroke="currentColor" stroke-width="1.5" ${rest}/></svg>`
  return (
    <div style={{ position: 'relative', display: 'flex', width: 14, height: 14 }}>
      <svg source={ring('')} style={{ position: 'absolute', top: 0, left: 0, width: 14, height: 14, color: ink(t, 0.2), pointerEvents: 'none' }} />
      {done > 0 && <svg source={ring(`stroke-linecap="round" stroke-dasharray="${arc.toFixed(2)} ${round.toFixed(2)}" transform="rotate(-90 7 7)"`)} style={{ position: 'absolute', top: 0, left: 0, width: 14, height: 14, color: t.taskRun, pointerEvents: 'none' }} />}
    </div>
  )
}
