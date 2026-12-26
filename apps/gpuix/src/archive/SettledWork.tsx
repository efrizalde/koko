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
  const [cleanup, setCleanup] = useState<ThreadCleanup | null>(null)
  const [busy, setBusy] = useState<'all' | number | null>(null)
  const [spoken, setSpoken] = useState<{ key: string; stopping: string | null; result: string }>({ key: '', stopping: null, result: '' })
  const stopping = useRef(false)
  const spokenKey = `${machineId ?? ''}:${thread.id}`
  const { settings } = useSettings()
  const live = useThreadLive(thread.id, machineId)
  // Only a thread that can be settled is asked: archived, or in a project that settles idle threads.
  const settles = thread.status === 'archived' || (settings?.thread_cleanup?.[thread.project_id]?.settle_after ?? 'never') !== 'never'
  useEffect(() => {
    const client = threadClientOrNull(thread.id, machineId)
    if (!client || !settles) { setCleanup(null); return }
    let live = true
    void client.call('cleanup.thread', { thread_id: thread.id }).then((next) => { if (live) setCleanup(next) }, () => { if (live) setCleanup(null) })
    return () => { live = false }
  }, [thread.id, thread.status, machineId, settles, live])
  const stop = async (pid?: number) => {
    if (stopping.current) return
    const client = threadClient(thread.id, machineId)
    if (!client) return
    const target = pid ? cleanup?.processes.find((process) => process.pid === pid)?.name ?? `process ${pid}` : null
    stopping.current = true
    setBusy(pid ?? 'all')
    setSpoken({ key: spokenKey, stopping: target ? `Stopping ${target}.` : 'Stopping everything this thread started.', result: '' })
    try {
      const result = await client.call('cleanup.thread.stop', { thread_id: thread.id, ...(pid ? { pids: [pid] } : {}) })
      setCleanup(result.cleanup)
      setSpoken({
        key: spokenKey,
        stopping: null,
        result: settledStopResult({
          target,
          stopped: result.stopped.length,
          skipped: (result.skipped ?? []).map((skipped) => skipped.reason),
          remaining: result.cleanup.processes.length,
        }),
      })
    } catch (e) {
      setSpoken({ key: spokenKey, stopping: null, result: '' })
      toastProblem(e, { action: 'stop what this thread started', projectId: thread.project_id })
    } finally { stopping.current = false; setBusy(null) }
  }
  const line = spoken.key === spokenKey ? settledWorkSpoken(spoken) : ''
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
