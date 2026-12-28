import { WorkingGlyph } from '../kit/Working.tsx'
import { formatEffort } from '@/lib/format'
import { modelNameIn, threadModels } from '../composer/modelName.ts'
import { useComposer } from '../composer/store.ts'
import { clockTime } from '../transcript/clock.ts'
import { Icon } from '../icons.tsx'
import { N } from '../nav/glyphs.ts'
import { T } from '../transcript/glyphs.ts'
import { Elapsed } from './Elapsed.tsx'
import { motion } from '@gpuix/react'
import { SwapOnChange, EASE } from '../motion/kit.tsx'
import { useEffect, useRef, useState, type ReactNode } from 'react'
import type { Thread } from '../../../../packages/koko-client/src/types.ts'
import { formatTokenCount, isSubagentQueued, subagentBarState, subagentSpan, subagentThreadPhase, subagentTokenCount } from '../../../../packages/koko-client/src/subagents.ts'
import { useNav } from '../nav/store.ts'
import { parentMachineOf } from '../nav/remoteChildren.ts'
import { openThread } from '../nav/history.ts'
import { controlSubagent } from '../requests/Activity.tsx'
import { getThreadOpen, subscribe, useApp, usePaneAccess, PaneProvider, type AppState } from '../state.ts'
import { Tip } from '../nav/overlay.tsx'
import { WavyRow } from '../transcript/WavyLine.tsx'
import { muted } from '../transcript/kit.tsx'
import { Button } from '../kit/Button.tsx'
import { copyText } from '../transcript/store.ts'
import { Label, ProviderMark, REDUCED_MOTION, useTheme } from '../ui.tsx'
import { PATCHED_NATIVE } from '../native/local-build.ts'

/** Keyboard history is instant. Pointer navigation follows the parent/child
 * hierarchy with a short native left/opacity tween; no JS animation loop. */
export function SubagentPageMotion({ children }: { children: ReactNode }) {
  const pane = usePaneAccess()
  const id = useApp(s => s.selectedId)
  const thread = useApp(s => s.open.thread)
  useApp(s => process.env.KOKO_STREAM_ISOLATE === '0' ? s.open : null)
  const child = useNav(s => id ? s.children[id] : undefined)
  const keyboard = useNav(s => s.keyboardNav)
  const t = useTheme()
  const live = pane.get()
  const previous = useRef<{ id: string | null; snapshot: AppState }>({ id, snapshot: live })
  // Keep the outgoing capture fresh without rendering the page shell for each
  // text delta. On navigation the old session still exists during publication.
  useEffect(() => pane.frozen ? undefined : subscribe(() => {
    const current = pane.get(), before = previous.current
    if (current.selectedId === before.id) before.snapshot = current
    else if (before.id) {
      const open = getThreadOpen(before.id)
      if (open) before.snapshot = { ...before.snapshot, open }
    }
  }), [pane])
  const [exit, setExit] = useState<{ id: string | null; snapshot: AppState; direction: number; token: number } | null>(null)
  const entrance = useRef({ id, direction: 0, token: 0 })
  if (previous.current.id !== id) {
    const before = previous.current
    const target = thread ?? child
    const direction = before.snapshot.open.thread?.subagent && before.snapshot.open.thread.parent_thread_id === id ? -1 : target?.subagent && target.parent_thread_id === before.id ? 1 : 0
    const play = !keyboard && !REDUCED_MOTION && direction !== 0
    entrance.current = { id, direction: play ? direction : 0, token: entrance.current.token + 1 }
    setExit(play ? { ...before, direction, token: entrance.current.token } : null)
  }
  previous.current = { id, snapshot: live }
  const token = entrance.current.token
  const pages = [...(exit && exit.id !== id ? [{ id: exit.id, snapshot: exit.snapshot, outgoing: true }] : []), { id, snapshot: undefined, outgoing: false }]
  return <div testId="page-motion" style={{ display: 'flex', flexGrow: 1, minHeight: 0, position: 'relative', overflow: 'hidden' }}>
    {pages.map(page => <motion.div key={page.id ?? 'draft'} testId={page.outgoing ? 'page-outgoing' : 'page-incoming'}
      initial={page.outgoing || !entrance.current.direction ? false : { translateX: entrance.current.direction * 64, opacity: .4 }}
      animate={{ translateX: page.outgoing ? -exit!.direction * 64 : 0, opacity: page.outgoing ? 0 : 1 }}
      transition={{ type: 'spring', duration: entrance.current.direction ? .26 : 0, bounce: .08 }}
      onMotionComplete={() => { if (page.outgoing) setExit(current => current?.token === token ? null : current) }}
      style={{ display: 'flex', flexDirection: 'column', position: page.outgoing ? 'absolute' : 'relative', top: 0, left: 0, width: '100%', height: '100%', flexGrow: 1, minHeight: 0, backgroundColor: t.content, pointerEvents: page.outgoing ? 'none' : 'auto' }}>
      <PaneProvider id={pane.id} snapshot={page.snapshot}>{children}</PaneProvider>
    </motion.div>)}
  </div>
}

/** Open the thread a subagent runs for: on the subagent's machine, the one its page is open on. */
function useOpenParent(thread: Thread): (() => void) | undefined {
  const machineId = useApp(s => s.selectedMachineId)
  const parentId = thread.parent_thread_id
  return parentId ? () => openThread(parentId, parentMachineOf(thread) ?? machineId) : undefined
}

export function SubagentBar({ thread, embedded = false }: { thread: Thread; embedded?: boolean }) {
  const t = useTheme(), info = thread.subagent!, phase = subagentThreadPhase(thread)
  const openParent = useOpenParent(thread)
  const span = subagentSpan(thread)
  // Lifecycle timestamps are sufficient here: the transcript already owns the
  // live elapsed clock. Settled values never wake React or GPUI.
  const elapsed = span?.endedAt != null ? span.endedAt - span.startedAt : null
  const state = subagentBarState(thread, elapsed)
  const tokens = formatTokenCount(subagentTokenCount(thread))
  const machineId = useApp(s => s.selectedMachineId)
  const models = useComposer(d => threadModels(d, thread.id, thread.provider, machineId))
  const model = thread.model && modelNameIn(models, thread.model)
  const details = [model, thread.effort && `${formatEffort(thread.effort)} effort`].filter(Boolean).join(' · ')
  const [pinned, setPinned] = useState(false)
  // Actions that appear because the child changed state fade in; a bar first rendered in that state shows them at once.
  const [firstPhase] = useState(phase)
  const settled = phase !== firstPhase
  return <div testId="subagent-bar" style={{ display: 'flex', alignItems: 'center', flexWrap: 'wrap', gap: 8, width: '100%', minHeight: 48, padding: 8, paddingLeft: 16, borderRadius: embedded ? 0 : 19.2, borderWidth: embedded ? 0 : 1, borderColor: t.border, backgroundColor: embedded ? undefined : t.surface }}>
    {/* Loader → check / alert and "Working" → "Done" cross-swap when the child settles (`IconSwap` / `TextSwap`). */}
    <SwapOnChange kind="icon" active={phase} style={{ width: 14, height: 14, flexShrink: 0 }}>
      {phase === 'working' ? <WorkingGlyph /> : <Icon source={phase === 'failed' ? N.statusFailed : T.check} size={14} color={phase === 'failed' ? t.red : muted(t)} />}
    </SwapOnChange>
    <SwapOnChange active={isSubagentQueued(thread) ? 'Starting' : state.label} style={{ flexShrink: 0 }}>
      <Label color={phase === 'failed' ? t.red : t.text} size={13}>{isSubagentQueued(thread) ? 'Starting' : state.label}</Label>
    </SwapOnChange>
    {phase === 'working' && span && !isSubagentQueued(thread) && <Elapsed startedAt={span.startedAt} endedAt={null} />}
    <div style={{ height: 16, width: 1, backgroundColor: t.border }} />
    <Tip label={details} disabled={!details} open={pinned} sideOffset={15} rootStyle={{ marginLeft: -4 }}>
      <div testId="subagent-usage" role={details ? 'button' : undefined} tabIndex={details ? 0 : undefined}
        aria-label={details ? [tokens, details].filter(Boolean).join(' · ') : undefined}
        onClick={details ? () => setPinned(value => !value) : undefined}
        onBlur={() => setPinned(false)} onMouseLeave={() => setPinned(false)}
        onKeyDown={e => {
          if (e.key === 'escape' && pinned) { e.preventDefault?.(); setPinned(false) }
          if (e.key === 'enter' || e.key === 'space') setPinned(value => !value)
        }}
        style={{ display: 'flex', alignItems: 'center', gap: 8, minHeight: 24, minWidth: 24, paddingLeft: 4, paddingRight: 4, borderRadius: 4,
          ...(details ? { cursor: 'pointer', hover: { backgroundColor: t.border },
            focusVisible: { outlineWidth: 2, outlineColor: t.link, outlineOffset: 2 } } as const : {}) }}>
        <ProviderMark kind={thread.provider.kind} size={12} />
        {tokens && <Label color={muted(t)} size={12}>{tokens}</Label>}
      </div>
    </Tip>
    <div style={{ flexGrow: 1 }} />
    {phase === 'failed' && (info.result || info.detail) && <BarAction play={settled}><Button variant="ghost" size="sm" onClick={() => copyText(info.result || info.detail || '')}>Copy error</Button></BarAction>}
    {openParent && <Button variant="ghost" size="sm" testId="subagent-open-parent" onClick={openParent}>Open parent</Button>}
    {phase === 'working' && info.capabilities?.background && !info.backgrounded && <Button variant="ghost" size="sm" testId="subagent-run-background" onClick={() => void controlSubagent(thread, 'background')}>Run in background</Button>}
    {phase === 'working' && info.capabilities?.stop !== false && <Button size="sm" testId="subagent-stop" onClick={() => void controlSubagent(thread, 'stop')}>Stop</Button>}
  </div>
}

export function SubagentDivider({ thread, end = false }: { thread: Thread; end?: boolean }) {
  const t = useTheme()
  const parent = useApp(s => s.threads.find(t => t.id === thread.parent_thread_id))
  const childParent = useNav(s => thread.parent_thread_id ? s.children[thread.parent_thread_id] : undefined)
  const openParent = useOpenParent(thread)
  const phase = subagentThreadPhase(thread)
  if (end && phase === 'working') return null

  const name = (parent?.title || childParent?.title)?.trim().replace(/\s+/g, ' ') || 'parent thread'
  const time = !end && thread.subagent?.started_at ? clockTime(thread.subagent.started_at) : ''
  const stopped = end && phase === 'stopped'
  const failed = end && phase === 'failed'
  const status = !end ? 'Subagent of' : stopped ? 'Stopped' : failed ? 'Failure reported to' : 'Result returned to'
  const label = stopped ? status : [status, name, time].filter(Boolean).join(' ')
  const color = failed ? t.red : muted(t)
  return (
    <WavyRow testId={end ? 'subagent-end' : 'subagent-divider'} ariaLabel={label} fresh={false}>
      <Tip label={openParent ? `Open parent: ${name}` : label} rootStyle={{ minWidth: 0, flexShrink: 1 }}>
        <div
          role={openParent ? 'button' : undefined}
          aria-label={openParent ? `${label}. Open parent` : undefined}
          tabIndex={openParent ? 0 : undefined}
          onClick={openParent}
          onKeyDown={openParent ? e => { if (e.key === 'enter' || e.key === 'space') openParent() } : undefined}
          style={{
            display: 'flex', alignItems: 'center', gap: 5, minWidth: 0, flexShrink: 1, height: 22,
            ...(openParent ? { cursor: 'pointer', borderRadius: 4, hover: { backgroundColor: t.border },
              focusVisible: { outlineWidth: 2, outlineColor: t.link, outlineOffset: 2 } } as const : {}),
          }}
        >
          {end ? <Icon source={failed ? T.alert : stopped ? N.stop : N.backToParent} size={13} color={color} />
            : <ProviderMark kind={thread.provider.kind} size={12} />}
          <Label color={color} size={12} lineHeight={16} style={{ whiteSpace: 'nowrap', flexShrink: 0 }}>{status}</Label>
          {!stopped && <Label color={t.text} size={12} lineHeight={16} weight={500} truncate>{name}</Label>}
          {!!time && <Label color={muted(t)} size={12} lineHeight={16} style={{ whiteSpace: 'nowrap', flexShrink: 0 }}>{`· ${time}`}</Label>}
        </div>
      </Tip>
    </WavyRow>
  )
}

/** `sa-bar-action`: a bar action that appears because the child changed state fades in from a 2 px blur over 150 ms (`--ease-out`). */
function BarAction({ play, children }: { play: boolean; children: ReactNode }) {
  return (
    <div
      paintTransform={play && PATCHED_NATIVE ? REDUCED_MOTION ? { initial: { opacity: 0 }, animate: { opacity: 1 }, transition: { duration: 0.15, ease: [...EASE.out] } } : { initial: { opacity: 0, blur: 2 }, animate: { opacity: 1, blur: 0 }, transition: { duration: 0.15, ease: [...EASE.out] } } : undefined}
      style={{ display: 'flex' }}
    >
      {children}
    </div>
  )
}
