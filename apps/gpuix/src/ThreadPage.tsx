import { ActivityScope } from './composer/ActivitySlot.tsx'
import { ArchivedBar } from './archive/ArchivedBar.tsx'
import { SettledWork } from './archive/SettledWork.tsx'
import { Composer } from './Composer.tsx'
import { ReadOnlyBar } from './composer/ReadOnlyBar.tsx'
import { useMeasureComposerOverlay } from './composer/height.ts'
import { useLaunch, useLaunchMotion } from './draft/Morph.tsx'
import { MoveBar } from './fork/MoveBar.tsx'
import { InboundBar } from './machines/InboundBar.tsx'
import { useTranscriptReleased } from './platform/surface.ts'
import { TranscriptReleased } from './platform/TranscriptReleased.tsx'
import { ErrorBoundary } from './shell/ErrorBoundary.tsx'
import { useApp, usePaneAccess, usePaneCompact } from './state.ts'
import { NativeSubagentComposer } from './subagents/Composer.tsx'
import { SubagentBar } from './subagents/Page.tsx'
import { PalFloatingHeader } from './pals/PalChatHero.tsx'
import { PalDeskStrip } from './pals/PalDeskStrip.tsx'
import { usePalForThread } from './pals/store.ts'
import { GUTTER, Transcript } from './Transcript.tsx'
import { useMessageColumnWidth } from './transcript/columnWidth.ts'
import { ThreadRequests, useBlockingRequest } from './transcript/Requests.tsx'

export function ThreadPage({ selectedId, onOpenMain }: { selectedId: string; onOpenMain?: () => void }) {
  const gutter = usePaneCompact() ? 20 : GUTTER
  const column = useMessageColumnWidth()
  const measureComposerOverlay = useMeasureComposerOverlay(1)
  const thread = useApp((s) => s.open.thread)
  const blocking = useBlockingRequest()
  // A hidden window releases its transcript (`platform/surface.ts`).
  const released = useTranscriptReleased()
  const pane = usePaneAccess()
  // Until the transcript loads, the listed thread already gives the composer its thread (no draft composer flashes in).
  const listed = useApp((s) => (s.open.thread ? null : s.threads.find((th) => th.id === selectedId && !th.subagent) ?? null))
  // Read-only is a durable property of the thread (archived, moved, inbound, `read_only`), so the
  // listed copy already decides it before the transcript loads: an older chat never opens with a
  // composer that accepts a send only to fail, and a transient load failure changes nothing here.
  const shown = thread ?? listed
  const hasComposer = !!shown && !blocking && !shown.subagent && !shown.inbound && !shown.read_only && !shown.moved && shown.status !== 'archived'
  const launch = useLaunch(pane.id, selectedId)
  const motion = useLaunchMotion(launch)
  const pal = usePalForThread(selectedId)
  const hasMessages = useApp((s) => s.open.blocks.length > 0)
  return (
    <>
      {released ? <TranscriptReleased /> : (
        <ErrorBoundary label="the transcript">
          <Transcript onOpenMain={onOpenMain} hasComposer={hasComposer} />
        </ErrorBoundary>
      )}
      {pal && hasMessages && <PalFloatingHeader pal={pal} />}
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
          {!blocking && (
            <ErrorBoundary label="the composer" compact>
              {shown?.status === 'archived' && !shown.subagent ? <ArchivedBar thread={shown} {...((shown as { machineId?: string }).machineId ? { machineId: (shown as { machineId?: string }).machineId! } : {})} /> : shown?.moved ? <MoveBar thread={shown} {...((shown as { machineId?: string }).machineId ? { machineId: (shown as { machineId?: string }).machineId! } : {})} /> : shown?.inbound ? <InboundBar thread={shown} /> : shown?.subagent ? shown.provider.kind === 'claude-code' ? <NativeSubagentComposer key={shown.id} thread={shown} /> : <SubagentBar thread={shown} /> : shown?.read_only ? <ReadOnlyBar /> : <Composer thread={shown} placeholderEnter={motion.placeholderEnter} />}
            </ErrorBoundary>
          )}
          </ActivityScope>
        </div>
      </div>
      {motion.over}
    </>
  )
}
