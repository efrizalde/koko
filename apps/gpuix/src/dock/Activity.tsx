import { Icon } from '../icons.tsx'
import { asError } from '../../../../packages/koko-client/src/problem.ts'
import { DOCK_ICONS } from './icons.ts'
import { muted, Tip } from '../nav/overlay.tsx'
import { memo, useCallback, useState, useSyncExternalStore } from 'react'
import type { KokoClient } from '../../../../packages/koko-client/src/client.ts'
import type { RuntimeTask, Thread, ThreadEvent } from '../../../../packages/koko-client/src/types.ts'
import { findSubagentFor } from '../../../../packages/koko-client/src/subagents.ts'
import { FILL_ISLAND } from '../MatrixLoader.tsx'
import { N } from '../nav/glyphs.ts'
import { useNav } from '../nav/store.ts'
import { onLiveEvent } from '../nav/live.ts'
import { machineHub } from '../machines/index.ts'
import { requireThreadClient, threadClientOrNull, useApp, useThreadLive } from '../state.ts'
import { RuntimeTaskRow } from '../transcript/rows.tsx'
import { clockDuration, ink, Label, useTheme } from '../ui.tsx'
import { ErrorLine, Section } from './parts.tsx'
import { IconButton } from '../kit/IconButton.tsx'
import { G } from '../composer/glyphs.ts'
import { activitySpoken, NO_BACKGROUND_WORK, NO_BACKGROUND_WORK_DETAIL } from './activitySpoken.ts'

export const isActiveTask = (task: RuntimeTask) => ['pending', 'running', 'waiting', 'stopping'].includes(task.status)

export function createMachineList<T extends Thread | RuntimeTask>(
  read: (client: KokoClient, id: string) => Promise<T[]>,
  change: (event: ThreadEvent, id: string) => T | string | undefined,
  seeded?: (rows: T[], local: boolean) => void,
) {
  type Snapshot = { rows: T[]; loaded: boolean; error: Error | null }
  type Feed = { snapshot: Snapshot; listeners: Set<() => void>; stop: () => void; retry: () => void }
  const empty: Snapshot = { rows: [], loaded: false, error: null }
  const feeds = new WeakMap<KokoClient, Map<string, Feed>>()
  const sequence = (row: T) => 'last_seq' in row ? row.last_seq : row.updated_seq

  function start(client: KokoClient, id: string, machine?: string): Feed {
    const local = machine === machineHub().localMachineId
    const listeners = new Set<() => void>()
    const rows = new Map<string, T>()
    let pending: (T | string)[] | null = []
    function apply(update: T | string) {
      if (typeof update === 'string') return rows.delete(update)
      const old = rows.get(update.id)
      if (old && sequence(old) > sequence(update)) return false
      rows.set(update.id, update)
      return true
    }
    function publish(error: Error | null) {
      feed.snapshot = { rows: [...rows.values()], loaded: !pending, error }
      for (const notify of listeners) notify()
    }
    function receive(event: ThreadEvent) {
      const update = change(event, id)
      if (update === undefined) return
      pending?.push(update)
      if (apply(update)) publish(feed.snapshot.error)
    }
    const stop = local ? onLiveEvent(receive) : machineHub().onMachineEvent((source, event) => {
      if (source === machine) receive(event)
    })
    async function load() {
      let result: T[]
      try { result = await read(client, id) }
      catch (e) {
        pending = null
        if (listeners.size) publish(asError(e))
        return
      }
      if (!listeners.size) return
      rows.clear()
      for (const row of result) rows.set(row.id, row)
      for (const update of pending!) apply(update)
      pending = null
      publish(null)
      seeded?.(feed.snapshot.rows, local)
    }
    const feed: Feed = { snapshot: empty, listeners, stop, retry() {
      if (pending) return
      pending = []
      publish(null)
      void load()
    } }
    void load()
    return feed
  }

  return function useList(id: string, machine?: string) {
    const connected = useApp(s => s.status === 'open')
    const live = useThreadLive(null, machine)
    const client = id && connected && live ? threadClientOrNull(null, machine) : null
    const subscribe = useCallback((notify: () => void) => {
      if (!client) return () => {}
      let lists = feeds.get(client)
      if (!lists) feeds.set(client, lists = new Map())
      let feed = lists.get(id)
      if (!feed) lists.set(id, feed = start(client, id, machine))
      feed.listeners.add(notify)
      return () => {
        feed.listeners.delete(notify)
        if (!feed.listeners.size) { feed.stop(); lists.delete(id) }
      }
    }, [client, id, machine])
    const current = () => client ? feeds.get(client)?.get(id) : undefined
    const snapshot = useSyncExternalStore(subscribe, () => current()?.snapshot ?? empty)
    return { ...snapshot, client, retry: () => current()?.retry() }
  }
}

const useTasksList = createMachineList<RuntimeTask>(
  async (client, id) => (await client.call('tasks.list', { thread_id: id, include_completed: true })).tasks,
  (event, id) => {
    if (event.thread_id === id && (event.kind === 'runtime_task_started' || event.kind === 'runtime_task_updated' || event.kind === 'runtime_task_completed')) return event.task
  },
)

export function useRuntimeTasks(threadId: string, ownerMachine?: string) {
  const selected = useApp(s => s.selectedMachineId)
  const machine = ownerMachine ?? selected ?? machineHub().localMachineId
  const { rows: tasks, loaded, error, retry } = useTasksList(threadId, machine)
  return { tasks, loaded, error, retry }
}

export function Activity({ tasks, error, loaded, retry }: ReturnType<typeof useRuntimeTasks>) {
  const t = useTheme()
  const children = useNav((s) => s.children)
  const groups = [
    { label: 'Active', tasks: tasks.filter(isActiveTask) },
    { label: 'Recent', tasks: tasks.filter((task) => !isActiveTask(task)) },
  ]
  const spoken = activitySpoken(loaded, error != null, groups[0].tasks.length, groups[1].tasks.length)
  return <div style={{ display: 'flex', flexDirection: 'column', flexGrow: 1, minHeight: 0, position: 'relative' }}>
    <div role="status" aria-live="polite" aria-label={spoken} style={{ position: 'absolute', left: 0, top: 0, width: 1, height: 1, opacity: 0, pointerEvents: 'none' }} />
    <ErrorLine error={error} action="load the background tasks" retry={retry} />
    {tasks.length === 0 ? loaded && !error ? <div style={{ display: 'flex', flexDirection: 'column', flexGrow: 1, alignItems: 'center', justifyContent: 'center', paddingLeft: 32, paddingRight: 32 }}><div style={{ display: 'flex', alignItems: 'center', justifyContent: 'center', width: 32, height: 32, borderRadius: 8, backgroundColor: t.buttonSecondary, marginBottom: 12 }}><Icon source={DOCK_ICONS.activity} size={16} color={muted(t, 0.7)} /></div><Label color={ink(t, 0.8)} size={14} weight={500}>{NO_BACKGROUND_WORK}</Label><Label color={muted(t, 0.6)} size={13} lineHeight={16} style={{ marginTop: 4, maxWidth: 256, textAlign: 'center' }}>{NO_BACKGROUND_WORK_DETAIL}</Label></div> : null :
      <div {...FILL_ISLAND} style={{ display: 'flex', flexGrow: 1, minHeight: 0 }}>
        <virtual-list testId="dock-activity-list" style={{ width: '100%', height: '100%' }}>
          {groups.flatMap((group) => group.tasks.length ? [
            <Section key={group.label} label={`${group.label} · ${group.tasks.length} ${group.tasks.length === 1 ? 'task' : 'tasks'}`} />,
            ...group.tasks.map((task) => <Task key={task.id} task={task} thread={findSubagentFor(Object.values(children), { taskId: task.id, toolCallId: task.tool_call_id })} />),
          ] : [])}
        </virtual-list>
      </div>}
  </div>
}

const Task = memo(function Task({ task, thread }: { task: RuntimeTask; thread?: Thread }) {
  const t = useTheme()
  const machine = useApp(s => s.selectedMachineId) ?? machineHub().localMachineId
  const [busy, setBusy] = useState(false)
  const [error, setError] = useState<Error | null>(null)
  const active = isActiveTask(task)
  const stopping = busy || task.status === 'stopping'
  const elapsed = task.stats.duration_ms ?? Math.max(0, Date.parse(task.completed_at ?? task.updated_at) - Date.parse(task.started_at))
  const metrics = [clockDuration(elapsed),
    task.stats.token_count ? `${Intl.NumberFormat(undefined, { notation: 'compact' }).format(task.stats.token_count)} tokens` : '',
    task.stats.cpu_percent != null ? `${task.stats.cpu_percent.toFixed(1)}% CPU` : '',
    task.stats.rss_kb != null ? `${(task.stats.rss_kb / 1024).toFixed(1)} MB` : '',
  ].filter(Boolean).join(' · ')
  const run = async (kind: 'stop' | 'background') => {
    setBusy(true); setError(null)
    try { await requireThreadClient(task.thread_id, machine).call(kind === 'stop' ? 'tasks.stop' : 'tasks.background', { thread_id: task.thread_id, task_id: task.id }) }
    catch (e) { setError(asError(e)) } finally { setBusy(false) }
  }
  return <div testId={`dock-task-${task.id}`} style={{ display: 'flex', flexDirection: 'column', paddingLeft: task.parent_id ? 22 : 8, paddingRight: 8, paddingBottom: 10 }}>
    <RuntimeTaskRow task={task} thread={thread} actions={active ? <>
      {task.capabilities.background && <Tip label="Move to background"><IconButton size="sm" icon={G.background} motion="backgroundTask" glyph={14} label="Move to background" disabled={busy} onClick={() => void run('background')} testId={`dock-task-background-${task.id}`} /></Tip>}
      {task.capabilities.stop && <Tip label={stopping ? 'Stopping…' : 'Stop'}><IconButton size="sm" icon={G.stop} motion="stopTask" glyph={12} color={t.red} label={stopping ? 'Stopping…' : 'Stop'} disabled={busy || task.status === 'stopping'} onClick={() => void run('stop')} testId={`dock-task-stop-${task.id}`} /></Tip>}
    </> : undefined} />
    <Label color={t.textSecondary} size={11} truncate style={{ paddingLeft: 22 }}>{task.detail || (task.last_tool_name ? `Using ${task.last_tool_name}` : task.backgrounded ? 'Running in background' : task.status)}</Label>
    <Label color={t.textTertiary} size={10} style={{ paddingLeft: 22, paddingTop: 3 }}>{metrics}</Label>
    <ErrorLine error={error} action="stop that task" />
  </div>
})
