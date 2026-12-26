import { ActivityToggle, useActivitySlot } from '../composer/ActivitySlot.tsx'
// The composer tray: one surface above the composer for everything running beside the turn — the turn's subagents,
// background tasks, helper threads and queued follow-ups — with one summary line that opens and closes it. It replaces the
// separate subagent strip, runtime activity strip, helper panel and queued card, so they no longer stack card on card.
// Wording, order and the default open state are shared rules (`packages/koko-client/src/composerTray.ts`).
//
// Inside, each kind of row has its own section under a label (`SectionLabel`, the `@` picker's): Subagents, Background tasks,
// Helpers, Queued. The subagents hang from a tree stem under their label (`../tree/`), in the glyph column the header's and
// the other sections' icons share.
//
// Motion (all on the P0 helpers): the body opens and closes with `Collapse` and the chevron turns with it (a keyboard toggle
// is instant); opening it by pointer draws the subagents' connectors in (`markTreeOpen`), closing draws them out; a row that
// arrives rises in (`Rise`, fresh rows only) and a section that appears rises in with its first row; a removed or sent queued
// row lifts out and closes up (`Leave`), and its label leaves with the last one; a subagent that settles cross-swaps its
// loader for a check or alert and dims to the finished ink (`Dim`, 150 ms, paint-only); a changed count in the summary swaps
// in place (`SwapOnChange`). Reduce Motion: fades, or nothing.
import { useNav } from '../nav/store.ts'
import { chordCaps, useCommandChord } from '../nav/keybindings.ts'
import { createContext, memo, useContext, useEffect, useMemo, useRef, useState, type ReactNode, type RefObject } from 'react'
import { motion, useGpuix, type PublicInstance } from '@gpuix/react'
import type { QueueHold, QueuedMessage, RuntimeTask, Thread } from '../../../../packages/koko-client/src/types.ts'
import { commandSummary, queuedPreview, trayDefaultOpen, traySummary, type TrayCounts } from '../../../../packages/koko-client/src/composerTray.ts'
import { stoppableSubagents, subagentCounts, subagentDetail, subagentSpan, subagentThreadPhase, subagentTypeLabel, type SubagentPhase } from '../../../../packages/koko-client/src/subagents.ts'
import { AttentionDot, glyph, Icon } from '../icons.tsx'
import { G } from '../composer/glyphs.ts'
import { Dim, Leave, useLeavingList } from '../composer/motion.tsx'
import { SECTION_LABEL, SectionLabel } from '../composer/Menu.tsx'
import { canSteer, palQueueNote } from '../../../../packages/koko-client/src/steering.ts'
import { mergeQueued, moveQueued, removeQueued, requestQueuedEdit, resumeQueued, setQueuedPaused, steerQueued, supportsPalJoin, supportsQueuePause, useComposer } from '../composer/store.ts'
import { queueHoldLabel, queuedPausedCount } from '../../../../packages/koko-client/src/queueHold.ts'
import { canMergeQueued, mergeConfirmation } from '../../../../packages/koko-client/src/queueMerge.ts'
import { Dialog, DialogHeader, Tip } from '../nav/overlay.tsx'
import { N } from '../nav/glyphs.ts'
import { useApp, type StateThread } from '../state.ts'
import { useMachineLists } from '../composer/machineTarget.ts'
import { usePalForThread } from '../pals/store.ts'
import { Chevron } from '../motion/Chevron.tsx'
import { Collapse, DURATION, EASE, Rise, SwapOnChange, revealTransform } from '../motion/kit.tsx'
import { openThread } from '../nav/history.ts'
import { PATCHED_NATIVE } from '../native/local-build.ts'
import { Elapsed } from '../subagents/Elapsed.tsx'
import { SubagentHover } from '../subagents/Hover.tsx'
import { FONT_MONO } from '../theme.ts'
import { T } from '../transcript/glyphs.ts'
import { reportError } from '../transcript/store.ts'
import { markTreeOpen, TICK_GAP, TreeGroup, TreeItem, TreeLines, useTreeSlot, type TreeShape } from '../tree/Tree.tsx'
import { ink, Label, ProviderMark, REDUCED_MOTION, useTheme } from '../ui.tsx'
import { controlSubagent, showDock, stopRuntimeTask, stoppableTasks } from './Activity.tsx'
import { isActiveTask } from '../dock/Activity.tsx'
import { Spinner } from '../kit/Spinner.tsx'
import { Button } from '../kit/Button.tsx'
import { IconButton, type IconButtonProps } from '../kit/IconButton.tsx'
import { A } from '../motion/actionGlyphs.ts'

/** Row height. The body scrolls once its rows and the labels after the first pass `MAX_ROWS` rows of height; a half row peeks
 *  under the edge. */
const ROW = 28
const MAX_ROWS = 7
/** The body's side padding and a row's own left padding: icons start 14px in, their column's centre is at 22. */
const BODY_PAD = 8
const ROW_PAD = 6
/** Subagent rows sit this far in, hanging from a stem in the icon column (the transcript's groups step in 22px too). */
const INDENT = 22
const STEM = BODY_PAD + ROW_PAD + 8
/** `TreeGroup` in a subagent row's coordinates (its left edge is BODY_PAD + INDENT in): the stem, and ticks stopping short of the icon. */
const SUBAGENT_TREE = { x: STEM - BODY_PAD - INDENT, tickEnd: ROW_PAD - TICK_GAP }
const labelHeight = (first: boolean) => (first ? SECTION_LABEL.firstTop : SECTION_LABEL.top) + SECTION_LABEL.line + SECTION_LABEL.bottom
/** The reader's open/closed choice per thread, for this session. */
const chosen = new Map<string, boolean>()

export interface TrayData {
  threadId: string
  subagents: readonly Thread[]
  tasks: readonly RuntimeTask[]
  helpers: readonly Thread[]
  queued: readonly QueuedMessage[]
  /** The queue's pause, when the daemon holds it after a stopped, failed, or limited turn. */
  queuedHold?: QueueHold | null
}

export function trayCounts({ subagents, tasks, helpers, queued, queuedHold }: Omit<TrayData, 'threadId'>): TrayCounts {
  return {
    subagents: subagentCounts(subagents.map(subagentThreadPhase)),
    tasks: tasks.length,
    helpers: { total: helpers.length, working: helpers.filter(c => c.status === 'running').length, approval: helpers.filter(c => c.status === 'awaiting-approval').length },
    queued: queued.length,
    queuedPaused: !!queuedHold && queued.length > 0,
    queuedPausedCount: queuedPausedCount(queued),
  }
}

export const trayVisible = (d: Omit<TrayData, 'threadId'>) => d.subagents.length + d.tasks.length + d.helpers.length + d.queued.length > 0

/** `divided`: the plan or a request card follows in the same surface, so whatever the tray shows ends with a hairline. */
export const ComposerTray = memo(function ComposerTray({ data, divided = false }: { data: TrayData; divided?: boolean }) {
  const t = useTheme()
  const { threadId, subagents, tasks, helpers, queued } = data
  const counts = trayCounts(data)
  const rows = subagents.length + tasks.length + helpers.length + queued.length
  const [defaultOpen] = useState(() => trayDefaultOpen(counts, rows))
  const [open, setOpen] = useState(() => chosen.get(threadId) ?? defaultOpen)
  // A keyboard toggle shows its end state at once; a pointer toggle animates.
  const [keyboard, setKeyboard] = useState(false)
  const toggle = (viaKeyboard: boolean) => {
    // A pointer open draws the subagents' connectors in with their rows; a keyboard toggle shows the end state.
    if (!open && !viaKeyboard) markTreeOpen()
    chosen.set(threadId, !open); setKeyboard(viaKeyboard); setOpen(!open)
  }
  const trigger = useMemo(() => <ActivityToggle counts={counts} open={open} toggle={toggle} />, [threadId, subagents, tasks, helpers, queued, open])
  const compact = useActivitySlot(trigger)
  // Every row the tray can stop: working subagents and running background tasks.
  const stoppable = stoppableSubagents(subagents)
  const stoppableTaskRows = stoppableTasks(tasks)
  const stopAll = stoppable.length + stoppableTaskRows.length >= 2
    ? () => {
      for (const child of stoppable) void controlSubagent(child, 'stop')
      for (const task of stoppableTaskRows) void stopRuntimeTask(task)
    }
    : undefined
  const stopSection: SectionKey | null = compact && stopAll
    ? (stoppable.length > 0 ? 'subagents' : 'tasks')
    : null
  const body = <TrayBody data={data} open={open} compact={compact} stopAll={stopAll} stopSection={stopSection} />
  return (
    <div testId="composer-tray" style={{ display: 'flex', flexDirection: 'column', minWidth: 0, ...(divided && (open || !compact) ? { borderBottomWidth: 1, borderColor: t.borderLight } : {}) }}>
      {!compact && <TrayHeader counts={counts} subagents={subagents} tasks={tasks} open={open} onToggle={toggle} onStopAll={stopAll} />}
      {keyboard ? (open ? body : null) : <Collapse open={open}>{body}</Collapse>}
    </div>
  )
}, (a, b) => a.divided === b.divided && a.data.threadId === b.data.threadId && a.data.subagents === b.data.subagents
  && a.data.tasks === b.data.tasks && a.data.helpers === b.data.helpers && a.data.queued === b.data.queued && a.data.queuedHold === b.data.queuedHold)

function TrayHeader({ counts, subagents, tasks, open, onToggle, onStopAll }: { counts: TrayCounts; subagents: readonly Thread[]; tasks: readonly RuntimeTask[]; open: boolean; onToggle: (keyboard: boolean) => void; onStopAll?: () => void }) {
  const t = useTheme()
  const segments = traySummary(counts)
  const working = counts.subagents.working > 0 || tasks.length > 0 || counts.helpers.working > 0
  const state = working ? 'working' : counts.subagents.failed > 0 ? 'failed' : counts.subagents.done + counts.subagents.stopped > 0 ? 'done' : 'queued'
  const label = segments.map(s => s.text).join(', ')
  const toggle = () => onToggle(false)
  // A working subagent shows its harness; with only background tasks running, a terminal.
  const lead = subagents.find(s => subagentThreadPhase(s) === 'working')
  const workingGlyph = lead ? <ProviderMark kind={lead.provider.kind} size={14} /> : <Icon source={G.terminal} size={14} color={ink(t, 0.5)} />
  return (
    // "Stop all" sits between the summary and the chevron but outside the toggle: GPUIX clicks bubble, and a stop must not
    // also close the tray. The summary is the focusable toggle; the chevron is a second pointer target for the same toggle.
    <div style={{ display: 'flex', alignItems: 'center', height: 36, minWidth: 0 }}>
      <div
        testId="composer-tray-toggle"
        role="button"
        tabIndex={0}
        aria-expanded={open}
        aria-label={`${label}. ${open ? 'Hide' : 'Show'} details`}
        onClick={toggle}
        onKeyDown={e => { if (e.key === 'enter' || e.key === 'space') onToggle(true) }}
        style={{ display: 'flex', alignItems: 'center', gap: 8, height: 36, paddingLeft: 14, paddingRight: 8, cursor: 'pointer', flexGrow: 1, flexShrink: 1, minWidth: 0 }}
      >
        <StatusGlyph phase={state} working={workingGlyph} />
        {/* The whole line swaps as one (`TextSwap`): swapping a single segment would slide its neighbours under the outgoing copy. */}
        <SwapOnChange active={label} style={{ justifyContent: 'flex-start', flexGrow: 1, flexShrink: 1, minWidth: 0, overflow: 'hidden' }}>
          <div style={{ display: 'flex', alignItems: 'center', minWidth: 0 }}>
            {segments.map((s, i) => (
              <div key={s.key} style={{ display: 'flex', alignItems: 'center', flexShrink: i === 0 ? 1 : 0, minWidth: i === 0 ? 0 : undefined }}>
                {i > 0 && <Label color={ink(t, 0.3)} size={12} lineHeight={16} style={{ paddingLeft: 5, paddingRight: 5 }}>·</Label>}
                <Label color={s.tone === 'failed' ? t.red : s.tone === 'lead' ? ink(t, 0.85) : ink(t, 0.55)} size={12} lineHeight={16} weight={500} truncate>{s.text}</Label>
              </div>
            ))}
          </div>
        </SwapOnChange>
      </div>
      {open && onStopAll && <Button size="sm" testId="subagents-stop-all" onClick={onStopAll}>Stop all</Button>}
      <div testId="composer-tray-chevron" onClick={toggle} style={{ display: 'flex', alignItems: 'center', height: 36, paddingLeft: 8, paddingRight: 8, flexShrink: 0, cursor: 'pointer' }}>
        <div style={{ display: 'flex', alignItems: 'center', justifyContent: 'center', width: 20, height: 20 }}>
          <Chevron open={open} source={T.chevronDown} turn={180} size={12} color={ink(t, 0.45)} />
        </div>
      </div>
    </div>
  )
}

/** What is working (its harness mark, or a terminal for a background task), then a check, an alert or a stop square; the change
 *  cross-swaps (`IconSwap`), the first state paints still. */
function StatusGlyph({ phase, working }: { phase: SubagentPhase | 'queued'; working: ReactNode }) {
  const t = useTheme()
  return (
    <SwapOnChange kind="icon" active={phase} style={{ width: 16, height: 16, flexShrink: 0 }}>
      {phase === 'working' ? working
        : phase === 'failed' ? <Icon source={T.alert} size={14} color={t.red} />
        : phase === 'stopped' ? <Icon source={G.stop} size={9} color={ink(t, 0.45)} />
        : phase === 'queued' ? <Icon source={G.clock} size={14} color={ink(t, 0.5)} />
        : <Icon source={T.check} size={14} color={ink(t, 0.45)} />}
    </SwapOnChange>
  )
}

type SectionKey = 'subagents' | 'tasks' | 'helpers' | 'queued'
const SECTION_NAME: Record<SectionKey, string> = { subagents: 'Subagents', tasks: 'Background tasks', helpers: 'Helpers', queued: 'Queued' }
interface TrayItem { key: string; node: ReactNode }
interface Section { key: SectionKey; rows: TrayItem[]; /** Every row is leaving: the label leaves with the last one. */ leaving: boolean }

function TrayBody({ data, open, compact, stopAll, stopSection }: { data: TrayData; open: boolean; compact: boolean; stopAll?: () => void; stopSection: SectionKey | null }) {
  const { threadId, subagents, tasks, helpers, queued } = data
  // Queued rows keep their last frame to leave (removed by hand, or sent when the turn ends); the others just go.
  const [entries, gone] = useLeavingList(queued)
  const editingId = useComposer(d => d.queuedEditing[threadId])
  // A Pal chat's messages join the running turn on their own: no Steer, and a line only when one has to wait.
  const pal = usePalForThread(threadId)
  const joins = !!pal && supportsPalJoin(threadId)
  const steerable = useApp(s => {
    if (!entries.length || joins) return false
    const thread = s.threads.find(x => x.id === threadId)
    return thread?.status === 'running' && canSteer(thread.provider)
  })
  const { providers } = useMachineLists(useApp(s => s.threads.find(x => x.id === threadId)?.machineId))
  const note = useApp(s => {
    const thread = joins && entries.length ? s.threads.find(x => x.id === threadId) : undefined
    return thread ? palQueueNote(pal!.profile.name, thread, providers.find(p => p.kind === thread.provider.kind)?.version) : null
  })
  // A reorder slides each moved row from its old place to its new one (paint-only, one row height per step).
  const slide = useQueueSlide(queued)
  const freshSubagents = useFreshIds(subagents)
  const freshTasks = useFreshIds(tasks)
  let liveIndex = 0
  const all: Section[] = [
    { key: 'subagents', leaving: false, rows: subagents.map((child, i) => ({ key: child.id, node: (
      <Rise key={child.id} kind="row" play={freshSubagents(child.id)}>
        <TreeItem joint="node" last={i === subagents.length - 1} index={i} count={subagents.length} anchor={ROW / 2}>
          <SubagentRow thread={child} />
        </TreeItem>
      </Rise>
    ) })) },
    { key: 'tasks', leaving: false, rows: tasks.map(task => ({ key: task.id, node: <Rise key={task.id} kind="row" play={freshTasks(task.id)}><TaskRow task={task} threadId={threadId} /></Rise> })) },
    { key: 'helpers', leaving: false, rows: helpers.map(child => ({ key: child.id, node: <HelperRow key={child.id} thread={child} /> })) },
    { key: 'queued', leaving: queued.length === 0, rows: entries.map(({ item, leaving, fresh }) => {
      const at = leaving ? -1 : liveIndex++
      const previousId = at > 0 ? queued[at - 1]!.id : null
      const row = <QueuedRow item={item} threadId={threadId} steerable={steerable} note={note} canMoveUp={at > 0} canMoveDown={at >= 0 && at < queued.length - 1}
        canMerge={at > 0 && canMergeQueued(queued, item.id) && editingId !== item.id && editingId !== previousId}
        confirmOrder={at > 0 ? mergeConfirmation(queued, item.id)?.order ?? null : null} />
      const offset = leaving ? undefined : slide?.(item.id, at)
      // The wrapper is always there: adding it only during a slide would remount the row and drop its focus.
      const slid = <div paintTransform={offset} style={{ display: 'flex', flexDirection: 'column' }}>{row}</div>
      return { key: item.id, node: leaving
        ? <Leave key={item.id} height={ROW} onDone={() => gone(item.id)}>{row}</Leave>
        : <Rise key={item.id} kind="row" play={fresh}>{slid}</Rise> }
    }) },
  ]
  const sections = all.filter(section => section.rows.length > 0)
  const queuedOnly = sections.length === 1 && sections[0]!.key === 'queued' && !data.queuedHold
  // A Pal's rows carry their own reason, so they need no "Queued" heading beside other sections.
  const unlabelled = (section: Section) => queuedOnly || (joins && section.key === 'queued' && !data.queuedHold)
  const freshSections = useFreshIds(sections.map(section => ({ id: section.key })))
  const stopAllAction = stopAll ? <Button size="sm" testId="subagents-stop-all" onClick={stopAll}>Stop all</Button> : undefined
  const label = (section: Section, first: boolean) => {
    const node = <TrayLabel section={section.key} first={first} threadId={threadId} hold={section.key === 'queued' ? data.queuedHold : null} action={section.key === stopSection ? stopAllAction : undefined} />
    // A section that appears rises in with its first row; one whose last row leaves closes up with it.
    return section.leaving ? <Leave key={`label-${section.key}`} height={labelHeight(first)} onDone={() => {}}>{node}</Leave>
      : <Rise key={`label-${section.key}`} kind="row" play={freshSections(section.key)}>{node}</Rise>
  }
  const budget = MAX_ROWS * ROW + labelHeight(true)
  // Measured without the rows already leaving: the body leaves its scrolling list as the leave starts, so the leave closes up
  // smoothly instead of the list snapping shorter once it ends.
  const content = sections.filter(section => !section.leaving).reduce((h, section, i) => h + labelHeight(i === 0) + (section.key === 'queued' ? queued.length : section.rows.length) * ROW, 0)
  if (content > budget) {
    // Past the budget: one virtual list of labels and rows (no nested scrollers), no enter/leave motion.
    const items = sections.flatMap((section, i) => [
      { key: `label-${section.key}`, node: label(section, i === 0), indent: 0, height: labelHeight(i === 0) },
      ...section.rows.map(row => ({ ...row, indent: section.key === 'subagents' ? INDENT : 0, height: ROW })),
    ])
    return (
      <div style={{ display: 'flex', flexDirection: 'column', ...(compact ? { paddingTop: 4 } : {}), paddingBottom: 6 }}>
        <TreeGroup {...SUBAGENT_TREE} open={open}>
          <virtual-list testId="composer-tray-list" style={{ width: '100%', height: peekHeight(items, budget + ROW / 2) }}>
            {items.map(item => <div key={item.key} style={{ display: 'flex', flexDirection: 'column', paddingLeft: BODY_PAD + item.indent, paddingRight: BODY_PAD }}>{item.node}</div>)}
          </virtual-list>
        </TreeGroup>
      </div>
    )
  }
  return (
    <div testId="composer-tray-body" style={{ display: 'flex', flexDirection: 'column', paddingLeft: BODY_PAD, paddingRight: BODY_PAD, ...(compact && !queuedOnly ? { paddingTop: 4 } : {}), paddingBottom: 6 }}>
      {sections.map((section, i) => (
        <div key={section.key} testId={`composer-tray-section-${section.key}`} style={{ display: 'flex', flexDirection: 'column' }}>
          {unlabelled(section) ? <div style={{ height: 6 }} /> : label(section, i === 0)}
          {section.key === 'subagents'
            ? <div style={{ display: 'flex', flexDirection: 'column', marginLeft: INDENT }}><TreeGroup {...SUBAGENT_TREE} open={open}>{section.rows.map(row => row.node)}</TreeGroup></div>
            : section.rows.map(row => row.node)}
        </div>
      ))}
    </div>
  )
}

/** The list's height: it ends halfway down the row nearest `target`, so the half row under the edge says the list goes on. */
export function peekHeight(items: readonly { key: string; height: number }[], target: number) {
  let top = 0, best = target, distance = Infinity
  for (const item of items) {
    const middle = top + item.height / 2
    if (!item.key.startsWith('label-') && Math.abs(middle - target) < distance) { distance = Math.abs(middle - target); best = middle }
    top += item.height
  }
  return best
}

/** A section's label; the subagents' stem starts under it, in the icon column, and runs on into the first row.
 * A paused queue's label carries the pause and its one Resume control, in
 * place of the plain "Queued" name the summary already said. */
function TrayLabel({ section, first, threadId, hold, action }: { section: SectionKey; first: boolean; threadId: string; hold?: QueueHold | null; action?: ReactNode }) {
  const t = useTheme()
  const shape = useMemo<TreeShape | null>(() => {
    if (section !== 'subagents') return null
    const top = first ? SECTION_LABEL.firstTop : SECTION_LABEL.top
    return { anchor: top + SECTION_LABEL.line / 2, below: { x: STEM - BODY_PAD, from: top + SECTION_LABEL.line } }
  }, [section, first])
  if (section === 'queued' && hold) {
    const resume = () => void resumeQueued(threadId, hold).catch(e => reportError('Unable to resume the queued messages', e))
    return (
      <div testId="composer-tray-label-queued" style={{ display: 'flex', alignItems: 'center', gap: 8, height: labelHeight(first), paddingLeft: ROW_PAD, paddingRight: 2, minWidth: 0 }}>
        <Label color={t.warning} size={13} weight={500} truncate>{queueHoldLabel(hold.reason)}</Label>
        <div style={{ flexGrow: 1 }} />
        <Button testId="queued-resume" variant="ghost" size="sm" onClick={resume}>Resume</Button>
      </div>
    )
  }
  // Align the action with the label text when a non-first section carries extra top padding (top > bottom).
  const offset = (first ? SECTION_LABEL.firstTop : SECTION_LABEL.top) - SECTION_LABEL.bottom
  return (
    <div testId={`composer-tray-label-${section}`} style={{ position: 'relative', display: 'flex', alignItems: 'center', justifyContent: 'space-between', gap: 8, minWidth: 0 }}>
      <SectionLabel first={first} inset={ROW_PAD}>{SECTION_NAME[section]}</SectionLabel>
      {action && <div style={{ display: 'flex', alignItems: 'center', flexShrink: 0, ...(offset ? { paddingTop: offset } : {}) }}>{action}</div>}
      {shape && <TreeLines shape={shape} />}
    </div>
  )
}

/** Paint transforms that slide reordered queued rows from their old place to their new one: one row height per
 *  step crossed, `DURATION.fast` on the smooth-out curve, instant under Reduce Motion. Only a pure reorder
 *  slides (same rows, new order); arrivals rise and removals leave on their own motion. */
function useQueueSlide(queued: readonly QueuedMessage[]) {
  const prev = useRef(queued)
  const generation = useRef(0)
  useEffect(() => { prev.current = queued; generation.current++ }, [queued])
  const before = prev.current
  if (before === queued || before.length !== queued.length || before.every((item, i) => item.id === queued[i].id)) return
  const positions = new Map(before.map((item, i) => [item.id, i]))
  if (!queued.every(item => positions.has(item.id))) return
  return (id: string, at: number) => {
    const dy = (positions.get(id)! - at) * ROW
    if (!dy) return
    return { initial: { translateY: dy }, animate: { translateY: 0 }, transition: { duration: REDUCED_MOTION ? 0 : DURATION.fast, ease: [...EASE.smoothOut] as [number, number, number, number] }, generation: generation.current }
  }
}

/** Ids present at the first render are not fresh: only rows that arrive later rise in (initial loads do not animate). */
const FRESH_MS = 400
function useFreshIds(items: readonly { id: string }[]) {
  const seen = useRef<Map<string, number> | null>(null)
  seen.current ??= new Map(items.map(item => [item.id, -Infinity]))
  const now = performance.now()
  for (const item of items) if (!seen.current.has(item.id)) seen.current.set(item.id, now)
  // Only while it is arriving: a row remounted later (the body switching to or from its scrolling list) paints at rest.
  return (id: string) => now - (seen.current!.get(id) ?? now) < FRESH_MS
}

/** A row's focus reporter. GPUIX focus events do not bubble, so the row's own `onFocus` never sees Tab landing on its
 *  open target or actions; they report here instead (focus-within). */
const RowFocus = createContext<((focused: boolean) => void) | null>(null)
function useRowFocus() {
  const report = useContext(RowFocus)
  return report ? { onFocus: () => report(true), onBlur: () => report(false) } : {}
}
/** Whether the row's actions are revealed, for an action group that keeps one control showing at rest. */
const RowReveal = createContext(false)

/** The shared row frame: a 16px glyph column, the text, and a right column that trades its value for actions on hover or
 *  keyboard focus (`pinned`: they stay, as a stopping task's spinner does; `pinActions`: the action group stays in
 *  layout and hides its own members, so one control can show at rest without the rest). */
function Row({ glyph, children, trailing, actions, pinned = false, pinActions = false, onOpen, onKeyDown, testId, hoverable = true }: { glyph: ReactNode; children: ReactNode; trailing?: ReactNode; actions?: ReactNode; pinned?: boolean; pinActions?: boolean; onOpen?: () => void; onKeyDown?: (e: { key?: string; modifiers?: { alt?: boolean } }) => void; testId?: string; hoverable?: boolean }) {
  const t = useTheme()
  const [hover, setHover] = useState(false)
  // Focused children, counted: Tab from one action to the next may focus the new one before blurring the old.
  const focusCount = useRef(0)
  const [focused, setFocused] = useState(false)
  const report = useMemo(() => (on: boolean) => { focusCount.current = Math.max(0, focusCount.current + (on ? 1 : -1)); setFocused(focusCount.current > 0) }, [])
  const reveal = !!actions && (hover || focused || pinned)
  return (
    <RowFocus.Provider value={report}>
    <RowReveal.Provider value={reveal}>
      <div
        testId={testId}
        onMouseEnter={() => setHover(true)}
        onMouseLeave={() => setHover(false)}
        onKeyDown={onKeyDown}
        style={{ display: 'flex', alignItems: 'center', gap: 8, height: ROW, paddingLeft: 6, paddingRight: 4, borderRadius: 8, minWidth: 0, backgroundColor: hover && hoverable ? t.buttonSecondaryHover : 'transparent' }}
      >
        <div
          role={onOpen ? 'button' : undefined}
          tabIndex={onOpen ? 0 : undefined}
          onFocus={onOpen ? () => report(true) : undefined}
          onBlur={onOpen ? () => report(false) : undefined}
          onClick={onOpen}
          onKeyDown={onOpen ? e => { if (e.key === 'enter' || e.key === 'space') onOpen() } : undefined}
          style={{ display: 'flex', alignItems: 'center', gap: 8, flexGrow: 1, flexBasis: 0, minWidth: 0, height: ROW, cursor: onOpen ? 'pointer' : 'default' }}
        >
          <div style={{ display: 'flex', alignItems: 'center', justifyContent: 'center', width: 16, height: 16, flexShrink: 0 }}>{glyph}</div>
          <div style={{ display: 'flex', alignItems: 'center', gap: 6, flexGrow: 1, minWidth: 0, overflow: 'hidden' }}>{children}</div>
        </div>
        {(trailing || actions) && (
          <div style={{ position: 'relative', display: 'flex', alignItems: 'center', justifyContent: 'flex-end', minWidth: 52, height: ROW, paddingLeft: 4, paddingRight: 2, flexShrink: 0, overflow: 'hidden' }}>
            {/* The visible side sizes the column. Keep hidden actions mounted for Tab, clipped during their exit. */}
            {trailing && <div paintTransform={actions ? revealTransform(!reveal, false) : undefined} style={{ display: 'flex', ...(reveal ? { position: 'absolute', right: 2 } : {}), ...(PATCHED_NATIVE || !actions ? {} : { opacity: reveal ? 0 : 1 }), ...(actions ? { pointerEvents: 'none' } : {}) }}>{trailing}</div>}
            {actions && (
              <div paintTransform={pinActions ? undefined : revealTransform(reveal)} style={{ display: 'flex', gap: pinActions ? 0 : 2, flexShrink: 0, ...(!reveal && !pinActions ? { position: 'absolute', right: 2, top: 2, pointerEvents: 'none' } : {}), ...(PATCHED_NATIVE || pinActions ? {} : { opacity: reveal ? 1 : 0 }) }}>
                {actions}
              </div>
            )}
          </div>
        )}
      </div>
    </RowReveal.Provider>
    </RowFocus.Provider>
  )
}

/** `keep`: the title holds up to 70% of the row before a long detail beside it gives way. */
function Title({ children, mono = false, keep = false, testId }: { children: string; mono?: boolean; keep?: boolean; testId?: string }) {
  const t = useTheme()
  return <div testId={testId} style={{ display: 'flex', flexShrink: keep ? 0 : 1, minWidth: 0, ...(keep ? { maxWidth: '70%' } : {}) }}><Label color={ink(t, mono ? 0.8 : 0.88)} size={mono ? 12 : 13} lineHeight={18} font={mono ? FONT_MONO : undefined} truncate>{children}</Label></div>
}
/** `cap` bounds a shrinkable meta too, so a long detail cannot squeeze the title out of a narrow row. */
function Meta({ children, color, shrink = false, cap }: { children: string; color?: string; shrink?: boolean; cap?: string }) {
  const t = useTheme()
  return <div style={{ display: 'flex', flexShrink: shrink ? 1 : 0, minWidth: 0, maxWidth: cap ?? (shrink ? undefined : '45%') }}><Label color={color ?? ink(t, 0.42)} size={13} lineHeight={18} truncate>{children}</Label></div>
}
function Clock({ startedAt, endedAt }: { startedAt: number; endedAt: number | null }) {
  const t = useTheme()
  return <Elapsed startedAt={startedAt} endedAt={endedAt} size={12} tabular color={ink(t, 0.42)} />
}
function IconAction({ label, glyph, color, size = 12, onClick, busy = false, testId }: { label: string; glyph: string; color?: string; size?: number; onClick: () => void; busy?: boolean; testId: string }) {
  const focus = useRowFocus()
  // Busy: the same button, disabled, with a spinner in place of its glyph.
  return busy
    ? <IconButton testId={testId} label={label} icon={glyph} size="sm" disabled {...focus}><Spinner size={12} /></IconButton>
    : <IconButton testId={testId} label={label} icon={glyph} glyph={size} color={color} size="sm" onClick={onClick} {...focus} />
}

const SubagentRow = memo(function SubagentRow({ thread }: { thread: Thread }) {
  const t = useTheme()
  const phase = subagentThreadPhase(thread), info = thread.subagent!
  const span = subagentSpan(thread)
  const failure = phase === 'failed' ? subagentDetail(thread) : null
  const type = subagentTypeLabel(info.agent_type)
  const canBackground = phase === 'working' && info.capabilities?.background === true && !info.backgrounded
  const canStop = phase === 'working' && info.capabilities?.stop !== false
  const actions = canBackground || canStop ? <>
    {canBackground && <IconAction testId={`subagent-background-${thread.id}`} label={`Run ${thread.title || 'subagent'} in background`} glyph={G.background} size={13} onClick={() => void controlSubagent(thread, 'background')} />}
    {canStop && <IconAction testId={`subagent-stop-${thread.id}`} label={`Stop ${thread.title || 'subagent'}`} glyph={G.stopOutline} color={t.textSecondary} size={14} onClick={() => void controlSubagent(thread, 'stop')} />}
  </> : undefined
  const tree = useTreeSlot()
  return (
    // The root carries the row's tree slice (stem, tick or elbow), drawn after the row and outside its dimming.
    <div paintTransform={tree.rise} style={{ position: 'relative', display: 'flex', flexDirection: 'column', minWidth: 0 }}>
    {/* Finished and stopped rows settle to the quieter ink (150 ms fade, paint-only); working and failed rows stay at full. */}
    <Dim dimmed={phase === 'done' || phase === 'stopped'} level={0.7}>
      <SubagentHover thread={thread}>
        <div style={{ display: 'flex', flexDirection: 'column', flexGrow: 1, minWidth: 0 }}>
          <Row testId={`subagent-open-${thread.id}`} onOpen={() => openThread(thread.id, (thread as StateThread).machineId)} glyph={<StatusGlyph phase={phase} working={<ProviderMark kind={thread.provider.kind} size={14} />} />} actions={actions} trailing={span && <Clock startedAt={span.startedAt} endedAt={span.endedAt} />}>
            <Title keep={!!failure}>{thread.title || 'Subagent'}</Title>
            {failure ? <Meta color={t.red} shrink>{failure.text}</Meta> : type && <Meta>{type}</Meta>}
          </Row>
        </div>
      </SubagentHover>
    </Dim>
    {tree.lines}
    </div>
  )
})

const TaskRow = memo(function TaskRow({ task, threadId }: { task: RuntimeTask; threadId: string }) {
  const t = useTheme()
  const process = task.kind === 'process'
  const summary = process ? commandSummary(task.title) : { text: task.title, folder: null }
  const started = Date.parse(task.started_at)
  // Asked to stop: held until the task reports `stopping` or leaves the tray, and dropped again if the request failed.
  const [asked, setAsked] = useState(false)
  const stopping = asked || task.status === 'stopping'
  const name = summary.text || 'background task'
  const stop = () => { setAsked(true); void stopRuntimeTask(task).then(ok => { if (!ok) setAsked(false) }) }
  const actions = stopping || (task.capabilities.stop && isActiveTask(task))
    ? <IconAction testId={`runtime-task-stop-${task.id}`} label={`${stopping ? 'Stopping' : 'Stop'} ${name}`} glyph={G.stopOutline} color={t.textSecondary} size={14} busy={stopping} onClick={stop} />
    : undefined
  return (
    <Row testId={`runtime-task-${task.id}`} onOpen={() => showDock(threadId, 'activity')} glyph={<Icon source={process ? G.terminal : task.kind === 'agent' ? T.robot : G.workflow} size={14} color={ink(t, 0.5)} />}
      actions={actions} pinned={stopping}
      trailing={Number.isFinite(started) ? <Clock startedAt={started} endedAt={null} /> : undefined}>
      <Title mono={process}>{summary.text || 'Background task'}</Title>
      {summary.folder && <Meta>{`in ${summary.folder}`}</Meta>}
    </Row>
  )
})

const HelperRow = memo(function HelperRow({ thread }: { thread: Thread }) {
  const t = useTheme()
  const approval = thread.status === 'awaiting-approval'
  const waiting = useNav((s) => s.pending[thread.id]?.own) === 'question' ? 'Needs input' : 'Needs approval'
  const amber = t.variant === 'dark' ? '#fcd34d' : '#d97706'
  return (
    <Row testId={`helper-${thread.id}`} onOpen={() => openThread(thread.id, (thread as StateThread).machineId)}
      glyph={thread.status === 'running' ? <ProviderMark kind={thread.provider.kind} size={14} /> : approval ? <AttentionDot variant={t.variant} testId={`helper-attention-${thread.id}`} /> : thread.status === 'failed' ? <Icon source={T.alert} size={14} color={t.red} /> : <Icon source={T.check} size={14} color={ink(t, 0.45)} />}>
      <Title>{thread.title || 'Untitled'}</Title>
      <Meta color={approval ? amber : thread.status === 'failed' ? t.red : undefined}>{thread.status === 'running' ? 'Helper' : approval ? waiting : thread.status === 'failed' ? 'Failed' : 'Helper · idle'}</Meta>
    </Row>
  )
})

const QueuedRow = memo(function QueuedRow({ item, threadId, steerable, note, canMoveUp, canMoveDown, canMerge, confirmOrder }: { item: QueuedMessage; threadId: string; steerable: boolean; /** Why a Pal chat's row waits. */ note: string | null; canMoveUp: boolean; canMoveDown: boolean; canMerge: boolean; confirmOrder: string[] | null }) {
  const t = useTheme()
  const { renderer } = useGpuix()
  const preview = useMemo(() => queuedPreview(item.message), [item.message])
  const thumb = preview.images[0]
  const outline = ink(t, 0.1)
  const remove = () => void removeQueued(threadId, item.id).catch(e => reportError('Unable to remove follow-up', e))
  // Pausing holds only this row: later follow-ups still send around it,
  // and the row stays here, labelled, until it is resumed.
  const togglePaused = () => void setQueuedPaused(threadId, item.id, !item.paused).catch(e => reportError(item.paused ? 'Unable to resume follow-up' : 'Unable to pause follow-up', e))
  const steer = () => void steerQueued(threadId, item).catch(e => reportError('Couldn’t steer with this follow-up. If the turn just ended it was already sent; otherwise try again', e))
  // Editing loads the follow-up into the composer; saving keeps its place in the queue (`composer/promptDraft.ts`).
  const edit = () => { if (!requestQueuedEdit(threadId, item)) reportError('Unable to edit follow-up', new Error('The composer is not open for this chat.')) }
  // One position per move, past the neighbor crossed; a refusal re-reads the queue and says why (`queueMove.ts`).
  const move = (direction: 'up' | 'down') => void moveQueued(threadId, item.id, direction).catch(e => reportError('Unable to move follow-up', e))
  // Merge folds this follow-up into the one before it, keeping that row's
  // place; when an attachment would change paragraph, the order it will
  // send in is confirmed first (`queueMerge.ts`).
  const [confirming, setConfirming] = useState(false)
  const [merging, setMerging] = useState(false)
  const merge = () => {
    if (confirmOrder && !confirming) { setConfirming(true); return }
    setMerging(true)
    void mergeQueued(threadId, item.id)
      .then(() => setConfirming(false))
      .catch(e => reportError('Unable to merge follow-ups', e))
      .finally(() => setMerging(false))
  }
  // A keyboard move keeps the reader on this row: focus returns to the move button that can still move it
  // (the same direction first, so holding the path walks the row to the end, then offers the way back).
  const upButton = useRef<PublicInstance | null>(null)
  const downButton = useRef<PublicInstance | null>(null)
  const refocus = useRef<'up' | 'down' | null>(null)
  useEffect(() => {
    const direction = refocus.current
    if (!direction) return
    refocus.current = null
    const target = direction === 'up' ? (canMoveUp ? upButton.current : downButton.current) : (canMoveDown ? downButton.current : upButton.current)
    if (target) renderer?.focusElement?.(target.id)
  }, [canMoveUp, canMoveDown, renderer])
  // Marks a keyboard move for the refocus effect; the move itself runs through `onClick` (Enter/Space) or the
  // row's Alt+Arrow handler. A refused move changes nothing, so the effect never fires: drop the flag rather
  // than steal a later focus.
  const markKeyboardMove = (direction: 'up' | 'down') => {
    refocus.current = direction
    setTimeout(() => { if (refocus.current === direction) refocus.current = null }, 400)
  }
  const moveByKeyboard = (direction: 'up' | 'down') => { markKeyboardMove(direction); move(direction) }
  const onKeyDown = (e: { key?: string; modifiers?: { alt?: boolean } }) => {
    if (!e.modifiers?.alt) return
    if (e.key === 'up' && canMoveUp) moveByKeyboard('up')
    else if (e.key === 'down' && canMoveDown) moveByKeyboard('down')
  }
  const actions = <QueuedActions item={item} canMoveUp={canMoveUp} canMoveDown={canMoveDown} canMerge={canMerge} steerable={steerable && !item.paused} canPause={supportsQueuePause(threadId)} move={move} markKeyboardMove={markKeyboardMove} edit={edit} merge={merge} steer={steer} remove={remove} togglePaused={togglePaused} upButton={upButton} downButton={downButton} />
  return (<>
    <Row testId={`queued-${item.id}`} pinned={!canMoveDown && !canMoveUp && !preview.imageCount} pinActions={steerable && !item.paused} hoverable={false} onKeyDown={onKeyDown}
      glyph={thumb && preview.imagesOnly
        ? <img src={thumb} objectFit="cover" style={{ width: 16, height: 16, borderRadius: 4, borderWidth: 1, borderColor: outline }} />
        : <Icon source={preview.kind === 'update' ? G.workflow : G.clock} size={14} color={ink(t, 0.5)} />}
      trailing={preview.imageCount > 0 && !preview.imagesOnly ? <ImageCount count={preview.imageCount} thumb={thumb} /> : undefined}
      actions={actions}
    >
      <Title testId="queued-preview" keep={preview.kind === 'update'}>{preview.text}</Title>
      {/* Truncation order in a narrow row: pause state holds its place first, then a prompt's
          mention labels, then the words. Beside state the labels shrink under a lower cap, and
          an update row's detail (agent titles, an inbound body) always gives way. */}
      {preview.detail && (preview.kind === 'prompt' && !item.paused && !item.blocked_reason
        ? <Meta>{preview.detail}</Meta>
        : <Meta shrink cap={item.paused || item.blocked_reason ? '30%' : undefined}>{preview.detail}</Meta>)}
      {item.paused
        ? <Meta color={t.warning}>Paused</Meta>
        : item.blocked_reason
          ? <Meta color={t.warning}>{item.blocked_reason}</Meta>
          : note && <Meta>{note}</Meta>}
    </Row>
    {confirming && confirmOrder && (
      <Dialog testId={`queued-merge-confirm-${item.id}`} width={430} onClose={() => { if (!merging) setConfirming(false) }}>
        <DialogHeader title="Merge these follow-ups?" description="Editing the merged message would move an attachment to another paragraph. It will send in this order:" onClose={() => setConfirming(false)} />
        <div style={{ display: 'flex', flexDirection: 'column', gap: 4, paddingLeft: 16, paddingRight: 16, paddingTop: 4, paddingBottom: 4 }}>
          {confirmOrder.map((line, index) => (
            <div key={index} style={{ display: 'flex', gap: 8, minWidth: 0 }}>
              <Label color={ink(t, 0.42)} size={13} lineHeight={18}>{`${index + 1}.`}</Label>
              <Label color={ink(t, 0.85)} size={13} lineHeight={18} truncate>{line}</Label>
            </div>
          ))}
        </div>
        <div style={{ display: 'flex', justifyContent: 'flex-end', padding: 12, gap: 8 }}>
          <Button size="lg" disabled={merging} onClick={() => setConfirming(false)}>Cancel</Button>
          <Button testId={`queued-merge-confirm-merge-${item.id}`} size="lg" variant="primary" busy={merging} disabled={merging} onClick={merge}>Merge</Button>
        </div>
      </Dialog>
    )}
  </>)
})

/** The queued row's actions. A child component so `useRowFocus` runs inside the row's
 *  provider: calling it in QueuedRow's own body reads no provider and keyboard focus
 *  would never reveal the actions. */
function QueuedActions({ item, canMoveUp, canMoveDown, canMerge, steerable, canPause, move, markKeyboardMove, edit, merge, steer, remove, togglePaused, upButton, downButton }: { item: QueuedMessage; canMoveUp: boolean; canMoveDown: boolean; canMerge: boolean; steerable: boolean; canPause: boolean; move: (direction: 'up' | 'down') => void; markKeyboardMove: (direction: 'up' | 'down') => void; edit: () => void; merge: () => void; steer: () => void; remove: () => void; togglePaused: () => void; upButton: RefObject<PublicInstance | null>; downButton: RefObject<PublicInstance | null> }) {
  const focus = useRowFocus()
  const editQueuedChord = useCommandChord('edit-newest-queued')
  const reveal = useContext(RowReveal)
  // Steering only helps while the turn runs, so Steer stays showing at rest and the rest reveal around it.
  // The actions before it collapse to nothing and grow back to its left, so the row text truncates and
  // Steer itself never moves under the pointer. Remove keeps its slot to Steer's right for the same reason.
  const slot = (node: ReactNode, keep = false) => steerable
    ? <motion.div initial={false} animate={{ width: keep || reveal ? 26 : 0, opacity: reveal ? 1 : 0 }}
        transition={{ duration: REDUCED_MOTION ? 0 : reveal ? DURATION.quick : 0.1, ease: [...EASE.smoothOut] }}
        style={{ display: 'flex', justifyContent: keep ? 'flex-end' : 'flex-start', flexShrink: 0, overflow: 'hidden', ...(reveal ? {} : { pointerEvents: 'none' as const }) }}>{node}</motion.div>
    : node
  return <>
    {(canMoveUp || canMoveDown) && <>
      {slot(<QueueButton ref={upButton} testId={`queued-move-up-${item.id}`} label="Move follow-up up" icon={A.moveFollowUpUp} glyph={12} disabled={!canMoveUp} onClick={() => move('up')} onKeyboard={() => markKeyboardMove('up')} {...focus} />)}
      {slot(<QueueButton ref={downButton} testId={`queued-move-down-${item.id}`} label="Move follow-up down" icon={A.moveFollowUpDown} glyph={12} disabled={!canMoveDown} onClick={() => move('down')} onKeyboard={() => markKeyboardMove('down')} {...focus} />)}
    </>}
    {slot(<QueueButton testId={`queued-edit-${item.id}`} label="Edit queued message" icon={A.editQueued} shortcut={!canMoveDown && editQueuedChord ? chordCaps(editQueuedChord) : undefined} onClick={edit} {...focus} />)}
    {canMerge && slot(<QueueButton testId={`queued-merge-${item.id}`} label="Merge with previous follow-up" icon={glyph('git-merge')} onClick={merge} {...focus} />)}
    {canPause && slot(<QueueButton testId={`queued-pause-${item.id}`} label={item.paused ? 'Resume follow-up' : 'Pause follow-up'} icon={item.paused ? glyph('play') : glyph('pause')} onClick={togglePaused} {...focus} />)}
    {steerable && <SteerButton id={item.id} steer={steer} oldest={!canMoveUp} />}
    {slot(<QueueButton testId={`queued-remove-${item.id}`} label="Remove queued follow-up" icon={A.removeQueuedFollowUp} glyph={12} onClick={remove} {...focus} />, true)}
  </>
}

function QueueButton({ shortcut, tip, ...props }: IconButtonProps & { shortcut?: string[]; tip?: string }) {
  return <Tip label={tip ?? props.label} shortcut={shortcut}><IconButton size="sm" {...props} /></Tip>
}

function SteerButton({ id, steer, oldest }: { id: string; steer: () => void; oldest: boolean }) {
  const sendOldestChord = useCommandChord('send-oldest-queued')
  const t = useTheme()
  const focus = useRowFocus()
  const [hover, setHover] = useState(false)
  const [focused, setFocused] = useState(false)
  const expanded = hover || focused
  return (
    <QueueButton testId={`queued-steer-${id}`} icon={A.steerQueued} label="Steer now" tip="Send to the running turn" shortcut={oldest && sendOldestChord ? chordCaps(sendOldestChord) : undefined} onClick={steer}
      onMouseEnter={() => setHover(true)} onMouseLeave={() => setHover(false)}
      onFocus={() => { setFocused(true); focus.onFocus?.() }} onBlur={() => { setFocused(false); focus.onBlur?.() }}
      motion={false} style={{ width: undefined }}>
      {/* Grow toward the message so the pointer and the adjacent remove target stay put. */}
      <motion.div initial={false} animate={{ width: expanded ? 38 : 0, opacity: expanded ? 1 : 0 }}
        transition={{ duration: REDUCED_MOTION ? 0 : DURATION.fast, ease: [...EASE.smoothOut] }}
        style={{ display: 'flex', alignItems: 'center', justifyContent: 'flex-end', flexShrink: 0, overflow: 'hidden' }}>
        <Label size={12} weight={500} color={t.text} style={{ whiteSpace: 'nowrap', flexShrink: 0 }}>Steer</Label>
      </motion.div>
      <div style={{ display: 'flex', alignItems: 'center', justifyContent: 'center', width: 24, height: 24 }}>
        <Icon source={A.steerQueued} size={14} color={expanded ? t.text : t.iconSecondary} />
      </div>
    </QueueButton>
  )
}

function ImageCount({ count, thumb }: { count: number; thumb?: string }) {
  const t = useTheme()
  return (
    <div style={{ display: 'flex', alignItems: 'center', gap: 3, pointerEvents: 'none' }}>
      {thumb ? <img src={thumb} objectFit="cover" style={{ width: 14, height: 14, borderRadius: 3, borderWidth: 1, borderColor: ink(t, 0.1) }} /> : <Icon source={G.paperclip} size={12} color={ink(t, 0.45)} />}
      {count > 1 && <Label color={ink(t, 0.45)} size={12}>{`+${count - 1}`}</Label>}
    </div>
  )
}
