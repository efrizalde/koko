import { useEffect, useState, type ReactNode } from 'react'
import { ActivityScope } from './composer/ActivitySlot.tsx'
import { ArchivedBar } from './archive/ArchivedBar.tsx'
import { archivedBarInstanceKey } from './archive/archivedBarSpoken.ts'
import { SettledWork } from './archive/SettledWork.tsx'
import { Composer } from './Composer.tsx'
import { ReadOnlyBar } from './composer/ReadOnlyBar.tsx'
import { THREAD_PROBLEM_TITLE, threadHasProblem, threadProblemBody } from '../../../packages/koko-client/src/threadProblem.ts'
import { ProblemRow, ProblemState } from './kit/Problem.tsx'
import { useMeasureComposerOverlay } from './composer/height.ts'
import { useLaunch, useLaunchMotion } from './draft/Morph.tsx'
import { MoveBar } from './fork/MoveBar.tsx'
import { InboundBar } from './machines/InboundBar.tsx'
import { Rise } from './motion/kit.tsx'
import { Presence } from './motion/Presence.tsx'
import { onFrame } from './native/frame.ts'
import { useTranscriptReleased } from './platform/surface.ts'
import { TranscriptReleased } from './platform/TranscriptReleased.tsx'
import { ErrorBoundary } from './shell/ErrorBoundary.tsx'
import { selectPaneThread, useApp, usePaneAccess, usePaneCompact } from './state.ts'
import { NativeSubagentComposer } from './subagents/Composer.tsx'
import { SubagentBar } from './subagents/Page.tsx'
import { PalFloatingHeader, PalModelCard } from './pals/PalChatHero.tsx'
import { hasExplicitPalModel } from './pals/PalModelControl.tsx'
import { PalDeskStrip } from './pals/PalDeskStrip.tsx'
import { clientOfComputer } from './pals/transfer/remote.ts'
import { palForThread } from '../../../packages/koko-client/src/pals.ts'
import { useMachinePals } from './pals/store.ts'
import { GUTTER, Transcript, useTranscriptBottomSpace } from './Transcript.tsx'
import { useMessageColumnWidth } from './transcript/columnWidth.ts'
import { ThreadRequests, useBlockingRequest } from './transcript/Requests.tsx'
import { ink, useTheme } from './ui.tsx'

export function ThreadPage({ selectedId, onOpenMain, returning = false }: { selectedId: string; onOpenMain?: () => void; returning?: boolean }) {
  const gutter = usePaneCompact() ? 20 : GUTTER
  const column = useMessageColumnWidth()
  const measureComposerOverlay = useMeasureComposerOverlay(1)
  const thread = useApp((s) => s.open.thread)
  const blocking = useBlockingRequest()
  // A hidden window releases its transcript (`platform/surface.ts`).
  const released = useTranscriptReleased()
  const pane = usePaneAccess()
  // Keep the real editor in the first frame. Mount the list on the next
  // frame, then let large or still-loading chats crossfade from placeholders.
  const [enter] = useState(() => returning)
  // Until the transcript loads, the listed thread already gives the composer its thread (no draft composer flashes in).
  const listedRow = useApp((s) => s.threads.find((th) => th.id === selectedId && !th.subagent) ?? null)
  const listed = thread ? null : listedRow
  // Read-only is a durable property of the thread (archived, moved, inbound, `read_only`), so the
  // listed copy already decides it before the transcript loads: an older chat never opens with a
  // composer that accepts a send only to fail, and a transient load failure changes nothing here.
  const shown = thread ?? listed
  // The open copy can come from a cached snapshot taken before recovery
  // marked the damage; the listed row is the daemon's current word.
  const damaged = threadHasProblem(shown) || threadHasProblem(listedRow)
  const damagedBody = threadProblemBody(threadHasProblem(listedRow) ? listedRow : shown)
  const hasComposer = !!shown && !blocking && !damaged && !shown.subagent && !shown.inbound && !shown.read_only && !shown.moved && shown.status !== 'archived'
  const launch = useLaunch(pane.id, selectedId)
  const motion = useLaunchMotion(launch)
  const restoredOwner = useApp(s => s.open.thread?.id === selectedId ? s.open.consultationPalId : undefined)
  const hasMessages = useApp((s) => s.open.blocks.length > 0)
  // Restored tabs and old links can still name an internal consultation session.
  // Never mount its transcript or composer while opening the direct chat.
  const machine = useApp(s => s.selectedMachineId)
  const pals = useMachinePals(machine)
  const pal = palForThread(pals, selectedId)
  const owner = restoredOwner ?? pals.find(p => p.consultation_thread_ids?.includes(selectedId))?.id
  if (owner) return <OpenPalChat key={selectedId} palId={owner} directId={pals.find(p => p.id === owner)?.canonical_thread_id} selectedId={selectedId} />
  const transcript = <Transcript onOpenMain={onOpenMain} hasComposer={hasComposer} />
  return (
    <>
      {released ? <TranscriptReleased /> : (
        <ErrorBoundary label="the transcript">
          {enter ? <TranscriptEntrance column={column} gutter={gutter}>{transcript}</TranscriptEntrance> : transcript}
        </ErrorBoundary>
      )}
      {pal && !machine && hasMessages && <PalFloatingHeader pal={pal} />}
      {motion.under}
      <div ref={measureComposerOverlay} {...motion.overlay} style={{ position: 'absolute', left: 0, right: 0, bottom: 0, display: 'flex', justifyContent: 'center', paddingLeft: gutter, paddingRight: gutter, paddingBottom: 16 }}>
        {/* Pending approvals and questions stack on the composer; a blocking one replaces it. */}
        <div style={{ display: 'flex', flexDirection: 'column', alignItems: 'center', width: '100%', maxWidth: column, position: 'relative' }}>
          <ActivityScope enabled={hasComposer}>
          {motion.trayGhost}
          {!thread?.subagent && <ThreadRequests />}
          {!blocking && thread && !thread.subagent && !thread.inbound && (
            <ErrorBoundary label="what this thread left running" compact>
              <SettledWork thread={thread} {...((thread as { machineId?: string }).machineId ? { machineId: (thread as { machineId?: string }).machineId! } : {})} />
            </ErrorBoundary>
          )}
          {pal && !blocking && <PalDeskStrip pal={pal} />}
          {damaged && !blocking && (
            <div style={{ width: '100%', marginBottom: 8 }}>
              <ProblemRow testId="thread-damaged-problem" title={THREAD_PROBLEM_TITLE} body={damagedBody} />
            </div>
          )}
          {/* An empty chat asks in its hero; one with history asks here, above the closed composer. A damaged thread shows its problem instead. */}
          {pal && !machine && !damaged && !blocking && hasMessages && !hasExplicitPalModel(pal.profile.capabilities.model) && <PalModelCard key={pal.id} pal={pal} side="top" />}
          {!blocking && (
            <ErrorBoundary label="the composer" compact>
              {shown?.status === 'archived' && !shown.subagent ? <ArchivedBar key={archivedBarInstanceKey(shown.id, (shown as { machineId?: string }).machineId)} thread={shown} {...((shown as { machineId?: string }).machineId ? { machineId: (shown as { machineId?: string }).machineId! } : {})} /> : shown?.moved ? <MoveBar key={`${(shown as { machineId?: string }).machineId ?? ''}:${shown.id}`} thread={shown} {...((shown as { machineId?: string }).machineId ? { machineId: (shown as { machineId?: string }).machineId! } : {})} /> : shown?.inbound ? <InboundBar thread={shown} {...((shown as { machineId?: string }).machineId ? { machineId: (shown as { machineId?: string }).machineId! } : {})} /> : shown?.subagent ? shown.provider.kind === 'claude-code' ? <NativeSubagentComposer key={shown.id} thread={shown} /> : <SubagentBar thread={shown} /> : damaged ? null : shown?.read_only ? <ReadOnlyBar thread={shown} {...((shown as { machineId?: string }).machineId ? { machineId: (shown as { machineId?: string }).machineId! } : {})} /> : <Composer thread={shown} placeholderEnter={motion.placeholderEnter} />}
            </ErrorBoundary>
          )}
          </ActivityScope>
        </div>
      </div>
      {motion.over}
    </>
  )
}

function OpenPalChat({ palId, directId, selectedId }: { palId: string; directId?: string | null; selectedId: string }) {
  const pane = usePaneAccess()
  const machine = useApp(s => s.selectedMachineId)
  const available = useApp(s => !!directId && s.threads.some(th => th.id === directId && th.machineId === machine && th.status !== 'archived'))
  const [failed, setFailed] = useState(false)
  useEffect(() => {
    if (pane.frozen || failed) return
    let cancelled = false
    async function redirect() {
      const id = available && directId ? directId : (await clientOfComputer(machine ?? null).call('pals.open', { pal_id: palId })).thread_id
      if (!cancelled && pane.get().selectedId === selectedId) await selectPaneThread(pane.id, id, false, machine)
    }
    void redirect().catch(() => { if (!cancelled) setFailed(true) })
    return () => { cancelled = true }
  }, [available, directId, palId, machine, selectedId, pane, failed])
  return failed
    ? <ProblemState title="Couldn’t open the Pal chat" primary={{ label: 'Try again', onClick: () => setFailed(false) }} />
    : <div testId="opening-pal-chat" />
}

function TranscriptEntrance({ column, gutter, children }: { column: number; gutter: number; children: ReactNode }) {
  const pane = usePaneAccess()
  const [pending, setPending] = useState(true)
  const [waiting, setWaiting] = useState(() => {
    const { loaded, blocks } = pane.get().open
    return !loaded || blocks.length > 128
  })
  const loading = useApp(s => waiting && !s.open.loaded)
  useEffect(() => {
    if (pending) {
      const stop = onFrame(() => { stop(); setPending(false) })
      return stop
    }
    if (!waiting) return
    // After a slow fetch, hand off to the transcript's own sync indicator.
    if (loading) {
      const timer = setTimeout(() => setWaiting(false), 400)
      return () => clearTimeout(timer)
    }
    // Give the native list a layout frame before starting the crossfade.
    const stop = onFrame(() => { stop(); setWaiting(false) })
    return stop
  }, [waiting, pending, loading])
  return (
    <>
      {!pending && <Rise kind="surface" hold={waiting} style={{ flexGrow: 1, minHeight: 0 }}>{children}</Rise>}
      <Presence show={waiting} exit={{ to: { opacity: 0 }, duration: 0.12 }} style={{ position: 'absolute', left: gutter, right: gutter, top: 0, bottom: 0, pointerEvents: 'none' }}>
        <MessagePlaceholder column={column} />
      </Presence>
    </>
  )
}

function MessagePlaceholder({ column }: { column: number }) {
  const t = useTheme()
  const color = ink(t, 0.085)
  const bottom = useTranscriptBottomSpace()
  return (
    <div testId="home-placeholder" style={{ display: 'flex', flexDirection: 'column', flexGrow: 1, paddingBottom: bottom, justifyContent: 'flex-end', overflow: 'hidden' }}>
      <div style={{ width: '100%', maxWidth: column, alignSelf: 'center', display: 'flex', flexDirection: 'column', gap: 12 }}>
        <div style={{ width: '45%', height: 38, borderRadius: 18, backgroundColor: color, alignSelf: 'flex-end', marginBottom: 20 }} />
        {(['72%', '91%', '56%'] as const).map(width => <div key={width} style={{ width, height: 10, borderRadius: 5, backgroundColor: color }} />)}
        <div style={{ width: '100%', height: 132, borderRadius: 12, backgroundColor: ink(t, 0.045), marginTop: 8 }} />
      </div>
    </div>
  )
}
