import { useMemo, useRef, useState, type ReactNode } from 'react'
import { childState, delegationRoleLabel, lineageRows, plainLine } from '../../../../packages/koko-client/src/delegations.ts'
import { subagentDetail } from '../../../../packages/koko-client/src/subagents.ts'
import { seedFromGet } from '../../../../packages/koko-client/src/transcript.ts'
import type { Thread } from '../../../../packages/koko-client/src/types.ts'
import { glyph } from '../icons.tsx'
import { G } from '../composer/glyphs.ts'
import { useRuntimeTasks } from '../dock/Activity.tsx'
import { openAgentWorkflow, useLineage } from '../dock/Agents.tsx'
import { ErrorLine } from '../dock/parts.tsx'
import { addSideSnapshot, canShareSideContext } from '../dock/shareContext.ts'
import { mainChatPane, useSideChatLauncher } from '../dock/SideThread.tsx'
import { openSideThread } from '../dock/store.ts'
import { agentState, agentWorkflow, type WorkflowAgent } from '../dock/workflow.ts'
import { IconButton } from '../kit/IconButton.tsx'
import { machineHub } from '../machines/index.ts'
import { N } from '../nav/glyphs.ts'
import { openThread, openThreadInMain } from '../nav/history.ts'
import { Tip } from '../nav/overlay.tsx'
import { useNav } from '../nav/store.ts'
import { toastProblem } from '../problems/toast.ts'
import { toast } from '../shell/toasts.tsx'
import { getFocusedPaneId, getPane, ownProjectId, requireThreadClient, threadClientOrNull } from '../state.ts'
import { CHAT } from '../tabs/model.ts'
import { selectTab } from '../tabs/open.ts'
import { T } from '../transcript/glyphs.ts'
import { firstPageParams } from '../transcript/openFlow.ts'
import { Label, useTheme } from '../ui.tsx'
import { DetailRow, DetailSection, EmptyDetail } from './detailParts.tsx'
import { closeEnvironmentPanel } from './store.ts'
import { useThreadPalAvatar } from '../pals/threadAvatar.tsx'

interface Props { thread: Thread; machineId?: string; scope: string }

function viewSide({ thread, machineId }: Props, target: string) {
  closeEnvironmentPanel()
  openSideThread(thread.id, target, machineId)
}

function Action({ label, icon, testId, onClick, disabled }: { label: string; icon: string; testId: string; onClick: () => void; disabled?: boolean }) {
  return <Tip label={label} side="left" size={24}><IconButton size="sm" label={label} icon={icon} testId={testId} onClick={onClick} disabled={disabled} /></Tip>
}

function CompactList<T>({ id, items, render }: { id: string; items: T[]; render: (item: T, index: number) => ReactNode }) {
  const [all, setAll] = useState(false)
  const limit = 2
  return <>
    {(all || items.length <= limit ? items : items.slice(0, limit)).map(render)}
    {items.length > limit && <DetailRow testId={`environment-${id}-more`} label={all ? 'Show less' : `Show ${items.length - limit} more`} icon={all ? glyph('chevron-up') : N.chevronDown} onClick={() => setAll(!all)} />}
  </>
}

function Related({ owner, thread, relation, side = false }: { owner: Props; thread: Thread; relation?: string; side?: boolean }) {
  const t = useTheme()
  const title = thread.title || 'Untitled'
  const state = childState(thread, useNav(s => s.pending[thread.id]?.own))
  const main = () => { closeEnvironmentPanel(); openThreadInMain(thread.id, owner.machineId ?? machineHub().localMachineId) }
  const alongside = () => {
    if (!side) return viewSide(owner, thread.id)
    closeEnvironmentPanel()
    openThread(thread.id, owner.machineId, null, owner.thread.id)
  }
  const prefix = side || relation === 'Main chat' ? 'environment-side' : 'environment-lineage'
  const palAvatar = useThreadPalAvatar()
  const [sharing, setSharing] = useState(false)
  const sharingNow = useRef(false)
  async function share() {
    if (sharingNow.current) return
    const host = mainChatPane(owner.thread.id, getFocusedPaneId(), owner.machineId)
    if (!host) return toast.error('Open the main chat before adding this excerpt.')
    sharingNow.current = true
    selectTab(host, CHAT)
    const generation = getPane(host)?.generation
    const machine = owner.machineId ?? machineHub().localMachineId
    setSharing(true)
    try {
      const client = requireThreadClient(owner.thread.id, machine)
      const page = await client.call('threads.get', firstPageParams(thread.id))
      if (client !== threadClientOrNull(owner.thread.id, machine) || host !== getFocusedPaneId() || getPane(host)?.generation !== generation) return
      const snapshot = seedFromGet(page)
      if (!canShareSideContext(owner.thread.id, snapshot)) return toast.info('Finish a new reply in this side chat first.')
      if (!addSideSnapshot(owner.thread.id, thread.id, host, snapshot, owner.machineId)) return toast.info('Check the main composer for this excerpt, or open the chat and try again.')
      closeEnvironmentPanel()
    } catch (e) { toastProblem(e, { action: 'add the side chat to the main composer' }) }
    finally { sharingNow.current = false; setSharing(false) }
  }
  return <div style={{ display: 'flex', alignItems: 'center', minWidth: 0 }}>
    <div style={{ display: 'flex', flexDirection: 'column', flexGrow: 1, minWidth: 0 }}>
      <DetailRow label={title} mark={prefix === 'environment-lineage' ? thread.provider.kind : undefined} lead={prefix === 'environment-lineage' ? palAvatar(thread.id) : undefined} icon={side ? T.chatBubble : N.backToParent}
        testId={`${prefix}-${side ? 'open' : 'main'}-${thread.id}`} onClick={side ? alongside : main} tooltip={`${side ? 'Open on side' : 'Open in main'}: ${title}`}
        trailing={<Label size={12} color={state.phase === 'failed' ? t.red : t.textSecondary}>{side ? state.word : relation}</Label>} />
    </div>
    <Action icon={side ? N.window : N.panelRight} label={`${side ? 'Open in main' : 'Open on side'}: ${title}`} testId={`${prefix}-${side ? 'main' : 'side'}-${thread.id}`} onClick={side ? main : alongside} />
    {side && <Action label={sharing ? 'Adding excerpt…' : state.phase === 'working' || state.phase === 'waiting' ? 'Wait for the side chat to finish' : 'Add excerpt to main composer'} icon={sharing ? N.clock : T.share} testId={`environment-side-share-${thread.id}`} disabled={sharing || state.phase === 'working' || state.phase === 'waiting'} onClick={() => void share()} />}
  </div>
}

export function SideChatDetails(props: Props & { showEmpty: boolean }) {
  const { thread, machineId, scope } = props
  const { sideChats: chats, sideParent, client, loaded, error, retry } = useLineage(thread.id, ownProjectId(thread), machineId)
  const launcher = useSideChatLauncher(thread, machineId, target => viewSide(props, target))
  if (!props.showEmpty && !chats.length && !sideParent && !launcher.error && !launcher.busy) return <EmptyDetail id="sideChats" />
  const start = <DetailRow icon={T.chatBubble} label={launcher.busy ? 'Starting side chat…' : 'New side chat'} testId="environment-side-new"
    onClick={() => void launcher.start()} spinning={launcher.busy} disabled={!!launcher.reason || launcher.busy}
    tooltip={launcher.reason ?? 'Start from the last finished turn in the same folder'} />
  if (client && loaded && !error && !launcher.error && !chats.length && !sideParent) return start
  return <DetailSection title="Side chats" scope={scope} id="sideChats" summary={chats.length ? String(chats.length) : undefined}>
    {sideParent && <Related owner={props} thread={sideParent} relation="Main chat" />}
    {!client ? <DetailRow label="Reconnect to see side chats" icon={N.laptop} /> : !loaded ? <DetailRow spinning label="Loading side chats…" /> : <>
      <ErrorLine error={error} action="load side chats" retry={retry} testId="environment-side-error" />
      <CompactList id="side" items={chats} render={chat => <Related key={chat.id} owner={props} thread={chat} side />} />
      {start}
      <ErrorLine error={launcher.error} action="start a side chat" testId="environment-side-new-error" />
    </>}
  </DetailSection>
}

function Agent({ owner, agent, depth, toggle, open }: { owner: Props; agent: WorkflowAgent; depth: number; toggle?: () => void; open?: boolean }) {
  const t = useTheme()
  const { id, thread, task, title } = agent
  const pending = useNav(s => thread && s.pending[thread.id]?.own)
  const { word, phase, native, canStop } = agentState(agent, pending)
  const [details, setDetails] = useState(false)
  const [busy, setBusy] = useState<'stop' | 'background' | null>(null)
  const running = phase === 'working' || phase === 'waiting'
  const background = running && native && native.status !== 'stopping' && !native.backgrounded && (native.capabilities ?? task?.capabilities)?.background
  const view = () => thread ? viewSide(owner, thread.id) : setDetails(!details)
  async function control(action: 'stop' | 'background') {
    setBusy(action)
    try {
      const client = requireThreadClient(owner.thread.id, owner.machineId ?? machineHub().localMachineId)
      if (thread?.delegation) await client.call('threads.interrupt', { thread_id: thread.id, seen_through: thread.last_seq })
      else await client.call(action === 'stop' ? 'tasks.stop' : 'tasks.background', thread ? { thread_id: thread.id } : { thread_id: owner.thread.id, task_id: task!.id })
    } catch (e) { toastProblem(e, { action: action === 'stop' ? 'stop the agent' : 'move the agent to the background' }) }
    finally { setBusy(null) }
  }
  const note = thread?.delegation ? plainLine(thread.delegation.error || thread.delegation.result) || delegationRoleLabel(thread.delegation.role)
    : native === task ? task?.detail || task?.last_tool_name : thread && subagentDetail(thread)?.text
  return <div style={{ display: 'flex', flexDirection: 'column', paddingLeft: Math.min(depth, 3) * 12 }}>
    <div style={{ display: 'flex', alignItems: 'center', minWidth: 0 }}>
      {toggle && <Action label={`${open ? 'Collapse' : 'Expand'} ${title}`} testId={`environment-agent-tree-${id}`} icon={open ? N.chevronDown : N.chevronRight} onClick={toggle} />}
      <div style={{ display: 'flex', flexDirection: 'column', flexGrow: 1, minWidth: 0 }}>
        <DetailRow mark={thread?.provider.kind ?? owner.thread.provider.kind} testId={`environment-agent-view-${id}`} label={title} onClick={view} tooltip={`View ${title}${note ? `: ${plainLine(note)}` : ''}`}
          trailing={<Label size={12} color={phase === 'failed' ? t.red : t.textSecondary}>{busy === 'stop' ? 'Stopping…' : busy ? 'Moving…' : word}</Label>} />
      </div>
      {background && <Action label={`Move ${title} to background`} icon={G.background} testId={`environment-agent-background-${id}`} disabled={!!busy} onClick={() => void control('background')} />}
      {canStop && <Action label={`Stop ${title}`} icon={N.stop} testId={`environment-agent-stop-${id}`} disabled={!!busy} onClick={() => void control('stop')} />}
    </div>
    {details && task && <Label size={12} lineHeight={17} color={t.textSecondary} style={{ paddingLeft: 26, paddingRight: 6, paddingBottom: 4, userSelect: 'text' }}>{[
      note, task.model, task.stats.tool_uses != null && `${task.stats.tool_uses} tool calls`, task.stats.token_count != null && `${task.stats.token_count} tokens`, `Task: ${task.id}`,
    ].filter(Boolean).join('\n')}</Label>}
  </div>
}

export function LineageDetails(props: Props) {
  const t = useTheme()
  const { thread, machineId, scope } = props
  const { ancestors, branches, siblings, agents, client, loaded, error, retry } = useLineage(thread.id, ownProjectId(thread), machineId)
  const runtime = useRuntimeTasks(thread.id, machineId ?? machineHub().localMachineId)
  const [expanded, setExpanded] = useState<Record<string, boolean>>({})
  const workflow = useMemo(() => agentWorkflow(thread.id, agents, runtime.tasks, []), [thread.id, agents, runtime.tasks])
  const tree = useMemo(() => {
    const members = workflow.launches.flat()
    const byTask = new Map<string, string>()
    for (const member of members) if (member.task) byTask.set(member.task.id, member.id)
    for (const child of agents) if (!child.subagent && !child.delegation) members.push({ id: child.id, title: child.title || 'Untitled child', thread: child, startedAt: Date.parse(child.created_at) })
    return members.map(agent => ({
      id: agent.id, agent, subagent: agent.thread?.subagent, delegation: agent.thread?.delegation,
      status: agent.thread?.status ?? agent.task?.status, created_at: agent.task?.started_at ?? agent.thread?.created_at,
      parent_thread_id: agent.thread?.parent_thread_id ?? (agent.task?.parent_id ? byTask.get(agent.task.parent_id) : undefined) ?? thread.id,
    }))
  }, [workflow, agents, thread.id])
  const rows = useMemo(() => lineageRows(tree, thread.id, { expanded, maxDepth: Infinity }), [tree, thread.id, expanded])
  const { done, total, failed, stopped } = workflow
  const ready = loaded && runtime.loaded
  const related = ancestors.length + branches.length + siblings.length
  const active = total - done - failed - stopped
  const progress = total ? `${done} of ${total} done` : undefined
  if (!rows.length && !related && !error && !runtime.error) return <EmptyDetail id="lineage" message={!client ? 'Reconnect to see related threads' : ready ? 'No related threads' : 'Loading related threads…'} />
  return <DetailSection title="Lineage" scope={scope} id="lineage" summary={progress ?? (related ? String(related) : undefined)}>
    {!client ? <DetailRow icon={N.laptop} label="Reconnect to see related threads" /> : !ready ? <DetailRow label="Loading related threads…" spinning /> : <>
      <ErrorLine error={error} action="load related threads" retry={retry} testId="environment-lineage-error" />
      <ErrorLine error={runtime.error} action="load agent tasks" retry={runtime.retry} testId="environment-agent-error" />
      {!!related && <CompactList id="lineage" items={ancestors.concat(branches, siblings)} render={(target, index) => <Related key={target.id} thread={target} owner={props}
        relation={index === 0 && ancestors.length ? 'Parent' : index < ancestors.length ? 'Ancestor' : index < ancestors.length + branches.length ? (target.forked_from ? 'Fork' : 'From a quote') : 'Compare'} />} />}
      {total > 0 && <DetailRow label="Agent workflow" icon={N.users} testId="environment-workflow" onClick={() => { closeEnvironmentPanel(); openAgentWorkflow(thread.id, machineId) }}
        trailing={<Label color={t.textSecondary} size={12}>{[active > 0 && `${active} active`, failed && `${failed} failed`, stopped && `${stopped} stopped`].filter(Boolean).join(' · ')}</Label>} />}
      <CompactList id="agents" items={rows} render={({ thread: node, childCount, depth, open }) => <Agent key={node.id} owner={props} agent={node.agent} depth={depth} open={open}
        toggle={childCount ? () => setExpanded(previous => ({ ...previous, [node.id]: !open })) : undefined} />} />
    </>}
  </DetailSection>
}
