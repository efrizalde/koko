// What a settled thread left running (#297): processes and ports its agent or terminals started, with Stop all and a
// Stop per process. Shown above the archived strip, and above the composer once an idle thread settles. Read once
// when the thread settles or is opened, never polled.
import { useEffect, useRef, useState } from 'react'
import type { MachineId, Thread, ThreadCleanup, ThreadProcess } from '../../../../packages/koko-client/src/types.ts'
import { Button } from '../kit/Button.tsx'
import { glyph, Icon } from '../icons.tsx'
import { S } from '../settings/glyphs.ts'
import { useSettings } from '../settings/store.ts'
import { toastProblem } from '../problems/toast.ts'
import { threadClient, threadClientOrNull, useThreadLive } from '../state.ts'
import { FONT_MONO } from '../theme.ts'
import { muted } from '../transcript/kit.tsx'
import { Label, useTheme } from '../ui.tsx'
import { settledStopResult, settledWorkSpoken } from './settledWorkSpoken.ts'

const SHOWN = 4
const TABULAR = { fontVariantNumeric: 'tabular-nums' } as never

/** The headline: how many things still run. */
export function settledHeadline(processes: readonly ThreadProcess[]): string {
  const ports = processes.reduce((n, process) => n + (process.ports?.length ?? 0), 0)
  const things = processes.length === 1 ? '1 process' : `${processes.length} processes`
  if (ports === 0) return `${things} from this thread ${processes.length === 1 ? 'is' : 'are'} still running`
  return `${things} from this thread still ${ports === 1 ? 'serves 1 port' : `serve ${ports} ports`}`
}

export function SettledWork({ thread, machineId }: { thread: Thread; machineId?: MachineId }) {
  const identity = `${machineId ?? ''}:${thread.id}`
  const [cleanupState, setCleanupState] = useState<{ key: string; value: ThreadCleanup | null }>({ key: '', value: null })
  const [busyState, setBusyState] = useState<{ key: string; value: 'all' | number | null }>({ key: '', value: null })
  const [spoken, setSpoken] = useState<{ key: string; stopping: string | null; result: string }>({ key: '', stopping: null, result: '' })
  const stopping = useRef(new Set<string>())
  const identityRef = useRef(identity)
  identityRef.current = identity
  const cleanup = cleanupState.key === identity && cleanupState.value?.thread_id === thread.id ? cleanupState.value : null
  const busy = busyState.key === identity ? busyState.value : null
  const { settings } = useSettings()
  const live = useThreadLive(thread.id, machineId)
  // Only a thread that can be settled is asked: archived, or in a project that settles idle threads.
  const settles = thread.status === 'archived' || (settings?.thread_cleanup?.[thread.project_id]?.settle_after ?? 'never') !== 'never'
  useEffect(() => {
    const client = threadClientOrNull(thread.id, machineId)
    if (!client || !settles) { setCleanupState({ key: identity, value: null }); return }
    let live = true
    void client.call('cleanup.thread', { thread_id: thread.id }).then(
      (next) => { if (live && next.thread_id === thread.id) setCleanupState({ key: identity, value: next }) },
      () => { if (live) setCleanupState({ key: identity, value: null }) },
    )
    return () => { live = false }
  }, [identity, thread.id, thread.status, machineId, settles, live])
  const stop = async (pid?: number) => {
    if (stopping.current.has(identity)) return
    const client = threadClient(thread.id, machineId)
    if (!client) return
    const target = pid ? { pid, name: cleanup?.processes.find((process) => process.pid === pid)?.name ?? `process ${pid}` } : null
    const threadId = thread.id
    const projectId = thread.project_id
    stopping.current.add(identity)
    setBusyState({ key: identity, value: pid ?? 'all' })
    setSpoken({ key: identity, stopping: target ? `Stopping ${target.name}.` : 'Stopping everything this thread started.', result: '' })
    try {
      const result = await client.call('cleanup.thread.stop', { thread_id: threadId, ...(pid ? { pids: [pid] } : {}) })
      if (identityRef.current === identity && result.cleanup.thread_id === threadId) {
        setCleanupState({ key: identity, value: result.cleanup })
        setSpoken({
          key: identity,
          stopping: null,
          result: settledStopResult({
            target,
            stopped: result.stopped,
            skipped: result.skipped ?? [],
            remaining: result.cleanup.processes.map((process) => process.pid),
          }),
        })
      } else {
        setSpoken((current) => current.key === identity ? { key: identity, stopping: null, result: '' } : current)
      }
    } catch (e) {
      setSpoken((current) => current.key === identity ? { key: identity, stopping: null, result: '' } : current)
      if (identityRef.current === identity) toastProblem(e, { action: 'stop what this thread started', projectId })
    } finally {
      stopping.current.delete(identity)
      setBusyState((current) => current.key === identity ? { key: identity, value: null } : current)
    }
  }
  const line = spoken.key === identity ? settledWorkSpoken(spoken) : ''
  return (
    <>
      <div testId="settled-work-announcer" role="status" aria-live="polite" aria-label={line} style={{ position: 'absolute', left: 0, top: 0, width: 1, height: 1, opacity: 0, pointerEvents: 'none' }} />
      {cleanup?.settled && cleanup.processes.length > 0 && (
        <div style={{ display: 'flex', width: '100%', paddingBottom: 8 }}><SettledWorkView cleanup={cleanup} busy={busy} onStop={(pid) => void stop(pid)} /></div>
      )}
    </>
  )
}

/** The card for given processes; `settled.fixture.tsx` renders it with sample data. */
export function SettledWorkView({ cleanup, busy, onStop }: { cleanup: ThreadCleanup; busy: 'all' | number | null; onStop: (pid?: number) => void }) {
  const t = useTheme()
  const shown = cleanup.processes.slice(0, SHOWN)
  const more = cleanup.processes.length - shown.length
  return (
    <div testId="settled-work" style={{ display: 'flex', flexDirection: 'column', width: '100%', padding: 8, paddingLeft: 16, borderRadius: 19.2, borderWidth: 1, borderColor: t.border, backgroundColor: t.surface }}>
      <div style={{ display: 'flex', alignItems: 'center', gap: 8, minHeight: 32 }}>
        <Icon source={glyph('command-line')} size={14} color={muted(t)} />
        <Label color={t.text} size={13} truncate>{settledHeadline(cleanup.processes)}</Label>
        <div style={{ flexGrow: 1 }} />
        <Button size="sm" testId="settled-work-stop-all" busy={busy === 'all'} disabled={busy !== null && busy !== 'all'} onClick={() => onStop()}>Stop all</Button>
      </div>
      {shown.map((process) => (
        <div key={process.pid} testId={`settled-work-${process.pid}`} style={{ display: 'flex', alignItems: 'center', gap: 12, minHeight: 32, paddingLeft: 22 }}>
          <div style={{ display: 'flex', flexDirection: 'column', flexGrow: 1, flexShrink: 1, minWidth: 0 }}>
            <Label color={t.text} size={12} font={FONT_MONO} truncate>{process.command ?? process.name}</Label>
          </div>
          {(process.ports?.length ?? 0) > 0 && <Label color={t.textSecondary} size={12} style={TABULAR}>{`:${process.ports!.join(', :')}`}</Label>}
          <Button size="sm" variant="ghost" testId={`settled-work-stop-${process.pid}`} label={`Stop ${process.name}`} busy={busy === process.pid} disabled={busy !== null && busy !== process.pid} onClick={() => onStop(process.pid)}>Stop</Button>
        </div>
      ))}
      {more > 0 && <Label color={t.textTertiary} size={12} style={{ paddingLeft: 22, paddingTop: 4, paddingBottom: 4 }}>{more === 1 ? '1 more process. Stop all includes it.' : `${more} more processes. Stop all includes them.`}</Label>}
      {cleanup.may_miss && <Label color={t.textTertiary} size={12} style={{ paddingLeft: 22, paddingTop: 4, paddingBottom: 4 }}>Codex runs commands in its sandbox outside Full access, so some may be missing.</Label>}
    </div>
  )
}
