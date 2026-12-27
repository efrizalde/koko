import { useMemo, useState } from 'react'
import { delegationRoleLabel, launchGroupTitle, plainLine } from '../../../../packages/koko-client/src/delegations.ts'
import { subagentDetail, subagentGroupTitle } from '../../../../packages/koko-client/src/subagents.ts'
import type { Block } from '../../../../packages/koko-client/src/transcript.ts'
import type { RuntimeTask, Thread } from '../../../../packages/koko-client/src/types.ts'
import { Icon } from '../icons.tsx'
import { Button } from '../kit/Button.tsx'
import { FILL_ISLAND } from '../MatrixLoader.tsx'
import { N } from '../nav/glyphs.ts'
import { useNav } from '../nav/store.ts'
import { failure, type Failure } from '../problems/Line.tsx'
import { requireThreadClient, useApp } from '../state.ts'
import { Elapsed } from '../subagents/Elapsed.tsx'
import { TreeLines } from '../tree/Tree.tsx'
import { Label, useTheme } from '../ui.tsx'
import { ErrorLine } from './parts.tsx'
import { openSideThread } from './store.ts'
import { agentState, agentWorkflow, type WorkflowAgent } from './workflow.ts'

type Owner = { id: string; machineId?: string }

export function Workflow({ owner, agents, tasks }: { owner: Owner; agents: readonly Thread[]; tasks: readonly RuntimeTask[] }) {
  const t = useTheme()
  const selectBlocks = useMemo(() => {
    let seenBlocks: readonly Block[] | undefined
    let seenRelevant: Block[] = []
    return (s: { open: { thread?: { id: string } | null; blocks: Block[] } }) => {
      if (s.open.thread?.id !== owner.id) {
        if (seenRelevant.length) seenRelevant = []
        return null
      }
      const blocks = s.open.blocks
      if (blocks === seenBlocks) return seenRelevant
      seenBlocks = blocks
      const next = blocks.filter((b) => b.kind === 'runtime_task' || b.kind === 'tool')
      if (next.length === seenRelevant.length && next.every((b, i) => b === seenRelevant[i])) return seenRelevant
      seenRelevant = next
      return seenRelevant
    }
  }, [owner.id])
  const blocks = useApp(selectBlocks)
  const { launches, total, done, failed, stopped, waitingForAgents } = useMemo(() => agentWorkflow(owner.id, agents, tasks, blocks ?? []), [owner.id, agents, tasks, blocks])
  const summary = [`${done} of ${total} done`, failed && `${failed} failed`, stopped && `${stopped} stopped`].filter(Boolean).join(' · ')
  return <div {...FILL_ISLAND} testId="dock-workflow" style={{ display: 'flex', flexDirection: 'column', flexGrow: 1, minHeight: 0 }}>
    <div testId="dock-workflow-progress" style={{ display: 'flex', flexDirection: 'column', gap: 6, padding: 12 }}>
      <Label size={12} color={t.text} weight={500}>{summary}</Label>
      <div style={{ display: 'flex', height: 4, borderRadius: 2, backgroundColor: t.border }}>
        {done > 0 && <div style={{ width: `${100 * done / total}%`, borderRadius: 2, backgroundColor: t.text }} />}
      </div>
      {waitingForAgents && <Label size={12} color={t.textSecondary}>This thread is waiting for delegated agents.</Label>}
    </div>
    <div style={{ display: 'flex', flexGrow: 1, minHeight: 0 }}>
    <virtual-list testId="dock-workflow-list" style={{ width: '100%', height: '100%' }}>
      {launches.flatMap((members, index) => {
        const first = members[0]!
        const grouped = members.length > 1
        const rows = members.map((agent, i) => <WorkflowRow key={agent.id} agent={agent} owner={owner} grouped={grouped} last={i === members.length - 1} index={index} />)
        if (grouped) rows.unshift(<div key={`group:${first.id}`} testId={`dock-workflow-group-${first.id}`} style={{ position: 'relative', display: 'flex', alignItems: 'center', gap: 8, paddingLeft: 12, height: 32 }}>
          <Icon source={N.users} size={14} color={t.iconSecondary} />
          <Label size={12} color={t.text} weight={500}>{`Launch ${index + 1} · ${first.thread?.delegation ? launchGroupTitle(members.length) : subagentGroupTitle(members.length)}`}</Label>
          <TreeLines shape={{ anchor: 16, below: { x: 19, from: 26 } }} />
        </div>)
        return rows
      })}
    </virtual-list>
    </div>
  </div>
}

function WorkflowRow({ agent, owner, grouped, last, index }: { agent: WorkflowAgent; owner: Owner; grouped: boolean; last: boolean; index: number }) {
  const t = useTheme()
  const { thread, task, title, id } = agent
  const pending = useNav(s => thread ? s.pending[thread.id]?.own : undefined)
  const { phase, word, canStop, native } = agentState(agent, pending)
  const [busy, setBusy] = useState<'stop' | 'background' | null>(null)
  const [error, setError] = useState<Failure | null>(null)
  const [details, setDetails] = useState(false)
  const live = phase === 'working' || phase === 'waiting'
  const canBackground = live && native?.status !== 'stopping' && native?.capabilities?.background && !native.backgrounded
  const end = native?.completed_at ?? thread?.delegation?.completed_at ?? (native === task ? task?.updated_at : thread?.updated_at)
  const role = thread?.delegation ? delegationRoleLabel(thread.delegation.role) : thread?.subagent?.agent_type || task?.provider_type
  const note = thread?.delegation ? plainLine(thread.delegation.error || thread.delegation.result)
    : native === task ? task?.detail || (task?.last_tool_name ? `Using ${task.last_tool_name}` : null) : thread && subagentDetail(thread)?.text
  const control = async (action: 'stop' | 'background') => {
    setBusy(action); setError(null)
    try {
      const client = requireThreadClient(owner.id, owner.machineId)
      if (thread?.delegation) await client.call('threads.interrupt', { thread_id: thread.id, seen_through: thread.last_seq })
      else await client.call(action === 'stop' ? 'tasks.stop' : 'tasks.background', thread ? { thread_id: thread.id } : { thread_id: owner.id, task_id: task!.id })
    } catch (e) { setError(failure(action === 'stop' ? 'stop the agent' : 'move the agent to the background', e)) }
    finally { setBusy(null) }
  }
  return <div testId={`dock-workflow-agent-${id}`} style={{ position: 'relative', display: 'flex', flexDirection: 'column', paddingLeft: grouped ? 36 : 12, paddingRight: 12, paddingTop: 6, paddingBottom: 8, gap: 3 }}>
    <div style={{ display: 'flex', alignItems: 'center', gap: 8, minWidth: 0 }}>
      <Icon source={phase === 'failed' ? N.info : phase === 'done' ? N.circleCheck : phase === 'stopped' ? N.stop : N.clock} size={14} color={phase === 'failed' ? t.red : t.iconPrimary} />
      <Label size={13} lineHeight={20} color={t.text} weight={500} truncate style={{ flexGrow: 1 }}>{title}</Label>
      {agent.startedAt > 0 && (live || end) && <Elapsed startedAt={agent.startedAt} endedAt={live ? null : Date.parse(end!)} color={t.textSecondary} />}
    </div>
    <div style={{ display: 'flex', flexDirection: 'column', minWidth: 0, gap: 3, paddingLeft: 22 }}>
      <Label size={12} color={t.textSecondary} truncate>{[word, !grouped && `Launch ${index + 1}`, role].filter(Boolean).join(' · ')}</Label>
      {agent.parent && <Label size={12} color={t.textSecondary}>{`Launched by ${agent.parent}`}</Label>}
      {agent.waitedOn && <Label size={12} color={t.text} weight={500}>This thread is waiting for this agent.</Label>}
      {note && <Label size={12} color={t.textSecondary} truncate={!details}>{note}</Label>}
      {details && task && <Label size={12} color={t.textSecondary} style={{ userSelect: 'text' }}>{[
        `Task: ${task.id}`, task.model, task.stats.tool_uses != null && `Tool calls: ${task.stats.tool_uses}`, task.stats.token_count != null && `Tokens: ${task.stats.token_count}`,
      ].filter(Boolean).join('\n')}</Label>}
      <div style={{ display: 'flex', flexWrap: 'wrap', gap: 4, paddingTop: 2 }}>
        {thread ? <Button size="sm" testId={`dock-workflow-view-${id}`} label={`View ${title} on the side`} onClick={() => openSideThread(owner.id, thread.id)}>View</Button>
          : <Button size="sm" testId={`dock-workflow-view-${id}`} onClick={() => setDetails(!details)}>{details ? 'Hide details' : 'View details'}</Button>}
        {canBackground && <Button variant="ghost" size="sm" testId={`dock-workflow-background-${id}`} busy={busy === 'background'} disabled={!!busy} onClick={() => void control('background')}>Move to background</Button>}
        {canStop && <Button variant="ghost" size="sm" testId={`dock-workflow-stop-${id}`} label={`Stop ${title}`} danger busy={busy === 'stop'} disabled={!!busy} onClick={() => void control('stop')}>Stop</Button>}
      </div>
      <ErrorLine error={error?.error} action={error?.action} testId={`dock-workflow-error-${id}`} />
    </div>
    {grouped && <TreeLines shape={{ anchor: 16, branch: { x: 19, joint: 'node', last, tickEnd: 33 } }} />}
  </div>
}
