import { ArchivedBar } from './archive/ArchivedBar.tsx'
import { SettledWork } from './archive/SettledWork.tsx'
import { Composer } from './Composer.tsx'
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
import { COLUMN, GUTTER, Transcript } from './Transcript.tsx'
import { ThreadRequests, useBlockingRequest } from './transcript/Requests.tsx'

export function ThreadPage({ selectedId, onOpenMain }: { selectedId: string; onOpenMain?: () => void }) {
  const gutter = usePaneCompact() ? 20 : GUTTER
  const measureComposerOverlay = useMeasureComposerOverlay(1)
  const thread = useApp((s) => s.open.thread)
  const blocking = useBlockingRequest()
  // A hidden window releases its transcript (`platform/surface.ts`).
  const released = useTranscriptReleased()
  const pane = usePaneAccess()
  // Until the transcript loads, the listed thread already gives the composer its thread (no draft composer flashes in).
  const listed = useApp((s) => (s.open.thread ? null : s.threads.find((th) => th.id === selectedId && !th.subagent) ?? null))
  const launch = useLaunch(pane.id, selectedId)
  const motion = useLaunchMotion(launch)
  return (
    <>
      {released ? <TranscriptReleased /> : (
        <ErrorBoundary label="the transcript">
          <Transcript onOpenMain={onOpenMain} />
        </ErrorBoundary>
      )}
      {motion.under}
      <div ref={measureComposerOverlay} {...motion.overlay} style={{ position: 'absolute', left: 0, right: 0, bottom: 0, display: 'flex', justifyContent: 'center', paddingLeft: gutter, paddingRight: gutter, paddingBottom: 16 }}>
        {/* Pending approvals and questions stack on the composer; a blocking one replaces it. */}
        <div style={{ display: 'flex', flexDirection: 'column', alignItems: 'center', width: '100%', maxWidth: COLUMN, position: 'relative' }}>
          {motion.trayGhost}
          {!thread?.subagent && <ThreadRequests />}
          {!blocking && thread && !thread.subagent && !thread.inbound && (
            <ErrorBoundary label="what this thread left running" compact>
              <SettledWork thread={thread} {...((thread as { machineId?: string }).machineId ? { machineId: (thread as { machineId?: string }).machineId! } : {})} />
            </ErrorBoundary>
          )}
          {!blocking && (
            <ErrorBoundary label="the composer" compact>
              {thread?.status === 'archived' && !thread.subagent ? <ArchivedBar thread={thread} {...((thread as { machineId?: string }).machineId ? { machineId: (thread as { machineId?: string }).machineId! } : {})} /> : thread?.moved ? <MoveBar thread={thread} {...((thread as { machineId?: string }).machineId ? { machineId: (thread as { machineId?: string }).machineId! } : {})} /> : thread?.inbound ? <InboundBar thread={thread} /> : thread?.subagent ? thread.provider.kind === 'claude-code' ? <NativeSubagentComposer key={thread.id} thread={thread} /> : <SubagentBar thread={thread} /> : <Composer thread={thread ?? listed} placeholderEnter={motion.placeholderEnter} />}
            </ErrorBoundary>
          )}
        </div>
      </div>
      {motion.over}
    </>
  )
}
