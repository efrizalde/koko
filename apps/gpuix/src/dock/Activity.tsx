import { Icon } from '../icons.tsx'
import { asError, errorMessage } from '../../../../packages/koko-client/src/problem.ts'
import { DOCK_ICONS } from './icons.ts'
import { muted } from '../nav/overlay.tsx'
import { memo, useEffect, useState } from 'react'
import type { RuntimeTask, Thread } from '../../../../packages/koko-client/src/types.ts'
import { findSubagentFor } from '../../../../packages/koko-client/src/subagents.ts'
import { FILL_ISLAND } from '../MatrixLoader.tsx'
import { N } from '../nav/glyphs.ts'
import { useNav } from '../nav/store.ts'
import { onOpenEvent, threadClient } from '../state.ts'
import { RuntimeTaskRow } from '../transcript/rows.tsx'
import { clockDuration, ink, Label, useTheme } from '../ui.tsx'
import { DockEmpty, ErrorLine, Section } from './parts.tsx'
import { IconButton } from '../kit/IconButton.tsx'
import { G } from '../composer/glyphs.ts'
import { Tip } from '../nav/overlay.tsx'

export const isActiveTask = (task: RuntimeTask) => ['pending', 'running', 'waiting', 'stopping'].includes(task.status)
export function useRuntimeTasks(threadId: string) {
  const [tasks, setTasks] = useState<RuntimeTask[]>([])
  const [error, setError] = useState<Error | null>(null)
  const [loaded, setLoaded] = useState(false)
  const [reload, setReload] = useState(0)
  useEffect(() => {
    // A thread of a machine that is away has no live tasks to read.
    const client = (() => { try { return threadClient(threadId) } catch { return null } })()
    if (!client) return
    let current = true
    const updates = new Map<string, RuntimeTask>()
    const unsubscribe = onOpenEvent((event) => {
      if (event.thread_id !== threadId || (event.kind !== 'runtime_task_started' && event.kind !== 'runtime_task_updated' && event.kind !== 'runtime_task_completed')) return
      updates.set(event.task.id, event.task)
      setTasks((previous) => [...previous.filter((task) => task.id !== event.task.id), event.task])
    })
    setError(null)
    void client.call('tasks.list', { thread_id: threadId, include_completed: true }).then((result) => {
      if (!current) return
      const merged = new Map(result.tasks.map((task) => [task.id, task]))
      for (const [id, task] of updates) merged.set(id, task)
      setTasks([...merged.values()]); setLoaded(true)
    }, (e) => { if (current) { setError(asError(e)); setLoaded(true) } })
    return () => { current = false; unsubscribe() }
  }, [threadId, reload])
  return { tasks, error, loaded, retry: () => setReload((n) => n + 1) }
}

export function Activity({ tasks, error, loaded, retry }: ReturnType<typeof useRuntimeTasks>) {
  const t = useTheme()
  const children = useNav((s) => s.children)
  const groups = [
    { label: 'Active', tasks: tasks.filter(isActiveTask) },
    { label: 'Recent', tasks: tasks.filter((task) => !isActiveTask(task)) },
  ]
  return <>
    <ErrorLine error={error} action="load the background tasks" retry={retry} />
    {tasks.length === 0 ? loaded && !error ? <div style={{ display: 'flex', flexDirection: 'column', flexGrow: 1, alignItems: 'center', justifyContent: 'center', paddingLeft: 32, paddingRight: 32 }}><div style={{ display: 'flex', alignItems: 'center', justifyContent: 'center', width: 32, height: 32, borderRadius: 8, backgroundColor: t.buttonSecondary, marginBottom: 12 }}><Icon source={DOCK_ICONS.activity} size={16} color={muted(t, 0.7)} /></div><Label color={ink(t, 0.8)} size={14} weight={500}>No background work</Label><Label color={muted(t, 0.6)} size={13} lineHeight={16} style={{ marginTop: 4, maxWidth: 256, textAlign: 'center' }}>Agents and processes started by this thread appear here.</Label></div> : null :
      <div {...FILL_ISLAND} style={{ display: 'flex', flexGrow: 1, minHeight: 0 }}>
        <virtual-list testId="dock-activity-list" style={{ width: '100%', height: '100%' }}>
          {groups.flatMap((group) => group.tasks.length ? [
            <Section key={group.label} label={`${group.label} · ${group.tasks.length} ${group.tasks.length === 1 ? 'task' : 'tasks'}`} />,
            ...group.tasks.map((task) => <Task key={task.id} task={task} thread={findSubagentFor(Object.values(children), { taskId: task.id, toolCallId: task.tool_call_id })} />),
          ] : [])}
        </virtual-list>
      </div>}
  </>
}

const Task = memo(function Task({ task, thread }: { task: RuntimeTask; thread?: Thread }) {
  const t = useTheme()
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
    try { await threadClient(task.thread_id)!.call(kind === 'stop' ? 'tasks.stop' : 'tasks.background', { thread_id: task.thread_id, task_id: task.id }) }
    catch (e) { setError(asError(e)) } finally { setBusy(false) }
  }
  return <div testId={`dock-task-${task.id}`} style={{ display: 'flex', flexDirection: 'column', paddingLeft: task.parent_id ? 22 : 8, paddingRight: 8, paddingBottom: 10 }}>
    <RuntimeTaskRow task={task} thread={thread} actions={active ? <>
      {task.capabilities.background && <Tip label="Move to background"><IconButton size="sm" icon={G.background} glyph={14} label="Move to background" disabled={busy} onClick={() => void run('background')} testId={`dock-task-background-${task.id}`} /></Tip>}
      {task.capabilities.stop && <Tip label={stopping ? 'Stopping…' : 'Stop'}><IconButton size="sm" icon={G.stop} glyph={12} color={t.red} label={stopping ? 'Stopping…' : 'Stop'} disabled={busy || task.status === 'stopping'} onClick={() => void run('stop')} testId={`dock-task-stop-${task.id}`} /></Tip>}
    </> : undefined} />
    <Label color={t.textSecondary} size={11} truncate style={{ paddingLeft: 22 }}>{task.detail || (task.last_tool_name ? `Using ${task.last_tool_name}` : task.backgrounded ? 'Running in background' : task.status)}</Label>
    <Label color={t.textTertiary} size={10} style={{ paddingLeft: 22, paddingTop: 3 }}>{metrics}</Label>
    <ErrorLine error={error} action="stop that task" />
  </div>
})
