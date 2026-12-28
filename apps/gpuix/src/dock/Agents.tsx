import { WorkingGlyph } from '../kit/Working.tsx'
import { FencedMarkdown } from '../transcript/markdown.tsx'
import { pinChildThread } from '../tabs/Body.tsx'
import { machineHub } from '../machines/index.ts'
import { memo, useCallback, useMemo, useRef, useState, useSyncExternalStore, type ReactNode } from 'react'
import {
  canRemoveWorktree, canStopDelegation, childStartedAt, childEndedAt,
  delegationRoleLabel, diffstatLabel, lineageCounts, lineageRows, lineageSummary,
  resultNeedsClamp, workspaceLabel, type LineageRow,
} from '../../../../packages/koko-client/src/delegations.ts'
import { graphemePrefix } from '../../../../packages/koko-client/src/text.ts'
import type { RuntimeTask, Thread } from '../../../../packages/koko-client/src/types.ts'
import { Icon } from '../icons.tsx'
import { FILL_ISLAND } from '../MatrixLoader.tsx'
import { failure, type Failure } from '../problems/Line.tsx'
import { WorktreeProblem } from '../dialogs/WorktreeCleanup.tsx'
import { N } from '../nav/glyphs.ts'
import { openThreadInMain } from '../nav/history.ts'
import { Dialog, DialogHeader, muted } from '../nav/overlay.tsx'
import { getNav, setNav, useNav } from '../nav/store.ts'
import { Segmented } from '../kit/Segmented.tsx'
import { agentState } from './workflow.ts'
import { Workflow } from './workflowView.tsx'
import { chooseTab, openSideThread, setDock, useDock } from './store.ts'
import { lineageThreads } from './lineage.ts'
import { LoadingLines } from './loading.tsx'
import { agentsSpoken, AGENTS_EMPTY_BODY, AGENTS_EMPTY_TITLE, AGENTS_OFFLINE_BODY, AGENTS_OFFLINE_TITLE, type AgentsSpokenState } from './agentsSpoken.ts'
import { Chevron } from '../sidebar/rows.tsx'
import { Collapse, Rise, SwapOnChange } from '../motion/kit.tsx'
import { Elapsed } from '../subagents/Elapsed.tsx'
import { getState, ownProjectId, requireThreadClient, threadSyncKey } from '../state.ts'
import { createMachineList } from './Activity.tsx'
import { cachedMarkdownTheme } from '../transcript/kit.tsx'
import { ink, Label, modelLabel, ProviderMark, useTheme } from '../ui.tsx'
import { DockEmpty, ErrorLine, Section } from './parts.tsx'
import { Button } from '../kit/Button.tsx'
import { IconButton } from '../kit/IconButton.tsx'
import { flatTree, TICK_GAP, TreeLines, type TreeShape } from '../tree/Tree.tsx'
import { osLabels } from '../platform/os.ts'
import { A } from '../motion/actionGlyphs.ts'

const views = [{ label: 'Tree', value: 'tree' }, { label: 'Workflow', value: 'workflow' }]
const choices = new Map<string, { tree: Record<string, boolean>; detail: Record<string, boolean>; workflow?: boolean }>()
function initialChoices(id: string) {
  if (!choices.has(id)) {
    if (choices.size >= 40) choices.delete(choices.keys().next().value!)
    choices.set(id, { tree: {}, detail: {} })
  }
  return choices.get(id)!
}

const viewListeners = new Set<() => void>()
function subscribeView(notify: () => void) {
  viewListeners.add(notify)
  return () => { viewListeners.delete(notify) }
}
function setWorkflowView(key: string, workflow: boolean) {
  initialChoices(key).workflow = workflow
  for (const notify of viewListeners) notify()
}

type Owner = { id: string; machineId?: string }

type Runtime = { tasks: readonly RuntimeTask[]; loaded: boolean; error: Error | null; retry: () => void }
const useProjectThreads = createMachineList<Thread>(
  async (client, projectId) => (await client.call('threads.list', { project_id: projectId, include_subagents: true })).threads,
  (event, projectId) => {
    if (event.kind === 'thread_archived') return event.thread_id
    if (event.kind !== 'thread_created' && event.kind !== 'thread_updated') return
    const th = event.thread
    if (th.project_id === projectId) return th.inbound || th.status === 'archived' ? th.id : th
  },
  (threads, local) => {
    if (!local) return
    const children = getNav().children
    let next: typeof children | undefined
    for (const child of threads) {
      if (!child.parent_thread_id || child.inbound || child.status === 'archived' || (children[child.id]?.last_seq ?? -1) >= child.last_seq) continue
      next ??= { ...children }
      next[child.id] = child
    }
    if (next) setNav({ children: next })
  },
)

export function useLineage(ownerId: string, projectId: string, machineId?: string) {
  const { rows, client, loaded, error, retry } = useProjectThreads(projectId, machineId ?? machineHub().localMachineId)
  const children = useNav(state => state.children)
  const local = machineHub().localMachineId
  const related = useMemo(() => {
    // A parent-scoped refresh can see siblings missing from the project snapshot.
    const live = Object.values(children).filter((child: Thread & { machineId?: string }) =>
      (child.machineId ?? local) === (machineId ?? local) && child.project_id === projectId && !child.origin)
    return lineageThreads(rows, ownerId, live)
  }, [rows, ownerId, children, local, machineId, projectId])
  return { ...related, client, loaded, error, retry }
}

export function openAgentWorkflow(threadId: string, machineId?: string) {
  const key = threadSyncKey(threadId, machineId ?? machineHub().localMachineId)
  setWorkflowView(key, true)
  chooseTab(threadId, 'agents')
  setDock(threadId, { open: true }, machineId)
}

export function Agents({ thread, runtime }: { thread: Thread; runtime: Runtime }) {
  const machineId = getState().selectedMachineId ?? machineHub().localMachineId
  const owner = useMemo(() => ({ id: thread.id, machineId }), [thread.id, machineId])
  const key = threadSyncKey(thread.id, machineId)
  return <Lineage key={key} owner={owner} projectId={ownProjectId(thread)} choiceKey={key} runtime={runtime} />
}

function Lineage({ owner, projectId, choiceKey, runtime }: { owner: Owner; projectId: string; choiceKey: string; runtime: Runtime }) {
  const workflow = useSyncExternalStore(subscribeView, () => initialChoices(choiceKey).workflow ?? false)
  const { ancestors, branches, siblings, agents, client, loaded, error: loadError, retry } = useLineage(owner.id, projectId, owner.machineId)
  const [error, setError] = useState<Failure | null>(null)
  const [tree, setTree] = useState(() => initialChoices(choiceKey).tree)
  const [detail, setDetail] = useState(() => initialChoices(choiceKey).detail)
  const [removing, setRemoving] = useState<Thread | null>(null)
  const [busy, setBusy] = useState(false)
  const dockKeyboard = useNav((s) => s.keyboardNav)
  const dockInstant = useDock(owner.id).instant || dockKeyboard
  const rows = useMemo(() => lineageRows(agents, owner.id, { expanded: tree, maxDepth: Infinity }), [agents, owner.id, tree])
  const connectors = useMemo(() => flatTree(rows.map((row) => row.depth)), [rows])
  // `t-row-enter`: a row that appears after the list first showed (a new child, or children revealed by expanding) rises in; the
  // rows of the first load and of a thread switch render plainly. `fresh` keeps a row's flag for its whole life, so it never replays.
  const seen = useRef(new Set<string>())
  const fresh = useRef(new Set<string>())
  const seeded = useRef(false)
  for (const row of rows) {
    if (seen.current.has(row.thread.id)) continue
    seen.current.add(row.thread.id)
    if (seeded.current) fresh.current.add(row.thread.id)
  }
  if (loaded) seeded.current = true
  const counts = useMemo(() => lineageCounts(agents, owner.id), [agents, owner.id])
  const stoppable = useMemo(() => agents.filter(canStopDelegation), [agents])
  const hasWorkflow = agents.some(thread => thread.delegation || thread.subagent) || runtime.tasks.some(task => task.thread_id === owner.id && task.kind === 'agent')
  const toggleTree = useCallback((id: string, open: boolean) => setTree((previous) => {
    const next = { ...previous, [id]: open }; initialChoices(choiceKey).tree = next; return next
  }), [choiceKey])
  const toggleDetail = useCallback((id: string) => setDetail((previous) => {
    const next = { ...previous, [id]: !previous[id] }; initialChoices(choiceKey).detail = next; return next
  }), [choiceKey])
  const run = async (action: string, work: () => Promise<unknown>) => {
    setBusy(true); setError(null)
    try { await work() } catch (e) { setError(failure(action, e)) } finally { setBusy(false) }
  }

  const empty = !ancestors.length && !branches.length && !siblings.length && !rows.length
  const workflowTasks = empty ? runtime.tasks.filter(task => task.thread_id === owner.id && task.kind === 'agent').length : 0
  const spokenState: AgentsSpokenState = !client ? 'offline'
    : !loaded || (empty && !hasWorkflow && !runtime.loaded && !loadError && !error && !runtime.error) ? 'loading'
    : empty && !hasWorkflow && (loadError || error || runtime.error) ? 'failed'
    : empty && !hasWorkflow ? 'empty' : 'ready'
  const spoken = agentsSpoken(spokenState, {
    ancestors: ancestors.length, branches: branches.length, compare: siblings.length,
    agents: counts.total, workflowTasks,
  })
  const announcer = <div testId="dock-agents-announcer" role="status" aria-live="polite" aria-label={spoken} style={{ position: 'absolute', left: 0, top: 0, width: 1, height: 1, opacity: 0, pointerEvents: 'none' }} />
  const shell = (children: ReactNode) => <div style={{ position: 'relative', display: 'flex', flexDirection: 'column', flexGrow: 1, minHeight: 0 }}>{announcer}{children}</div>
  if (!client) return shell(<DockEmpty lineage instant={dockInstant} icon={N.laptop} title={AGENTS_OFFLINE_TITLE} body={AGENTS_OFFLINE_BODY} />)
  if (!loaded) return shell(<LoadingLines testId="dock-lineage-loading" />)
  return shell(<>
    <ErrorLine error={loadError} action="load related threads" retry={retry} projectId={projectId} />
    {error?.action === 'remove the worktree' ? <div style={{ padding: 8 }}><WorktreeProblem error={error.error} action={error.action} /></div> : <ErrorLine error={error?.error} action={error?.action} projectId={projectId} />}
    <ErrorLine error={runtime.error} action="load the agent tasks" retry={runtime.retry} testId="dock-workflow-problem" />
    {hasWorkflow && !empty && <div style={{ display: 'flex', paddingLeft: 12, paddingTop: 6, paddingBottom: 4 }}>
      <Segmented options={views} value={workflow ? 'workflow' : 'tree'} size="sm" tone="neutral" aria-label="Lineage view" testId="dock-lineage-view"
        onChange={value => setWorkflowView(choiceKey, value === 'workflow')} />
    </div>}
    {hasWorkflow && (empty || workflow) ? <Workflow owner={owner} agents={agents} tasks={runtime.tasks} />
      : empty ? !loadError && !error && !runtime.error && (runtime.loaded ? <DockEmpty lineage instant={dockInstant} icon={N.branch} title={AGENTS_EMPTY_TITLE} body={AGENTS_EMPTY_BODY} /> : <LoadingLines testId="dock-workflow-loading" />) :
      <div {...FILL_ISLAND} style={{ display: 'flex', flexGrow: 1, minHeight: 0 }}>
        <virtual-list testId="dock-agents-list" style={{ width: '100%', height: '100%' }}>
          {ancestors.map((thread, i) => <RelatedRow key={thread.id} owner={owner} thread={thread} relation={i === 0 ? 'Parent' : 'Ancestor'} />)}
          {branches.map(thread => <RelatedRow key={thread.id} owner={owner} thread={thread} relation={thread.forked_from ? 'Fork' : 'From a quote'} />)}
          {siblings.map(thread => <RelatedRow key={thread.id} owner={owner} thread={thread} relation="Compare" />)}
          {rows.length > 0 && <Section label={`Agents · ${lineageSummary(counts) || counts.total}`}>
            {stoppable.length >= 2 && <Button variant="ghost" size="sm" danger disabled={busy} onClick={() => void run('stop the agents', () => Promise.all(stoppable.map((th) => client.call('threads.interrupt', { thread_id: th.id, seen_through: th.last_seq }))))}>Stop all</Button>}
          </Section>}
          {rows.map((row, i) => <AgentRow key={row.thread.id} row={row} fresh={fresh.current.has(row.thread.id)} last={connectors[i]!.last} rails={railBits(connectors[i]!.continues)} detailOpen={!!detail[row.thread.id]} owner={owner} onToggleTree={toggleTree} onToggleDetail={toggleDetail} onRemove={setRemoving} />)}
        </virtual-list>
      </div>}
    {removing && <Dialog onClose={() => { if (!busy) setRemoving(null) }} width={420} testId="dock-remove-worktree">
      <DialogHeader title="Remove this worktree?" description={`${removing?.title || 'This agent'} left its worktree on disk because it has unmerged changes or a paused Git operation. Removing it deletes those files from ${osLabels().thisComputerInline} and discards any paused state, including an autostash. The branch is deleted only if already merged.`} onClose={() => { if (!busy) setRemoving(null) }} />
      <div style={{ display: 'flex', justifyContent: 'flex-end', gap: 8, padding: 12 }}>
        <Button size="lg" disabled={busy} onClick={() => setRemoving(null)}>Cancel</Button>
        <Button size="lg" variant="destructive" busy={busy} onClick={() => void run('remove the worktree', async () => { await client.call('delegations.worktree_remove', { thread_id: removing.id, force: true }); setRemoving(null) })}>{busy ? 'Removing…' : 'Remove worktree'}</Button>
      </div>
    </Dialog>}
  </>)
}

function OpenActions({ owner, thread }: { owner: Owner; thread: Thread }) {
  const title = thread.title || 'Untitled'
  return <>
    <Button size="sm" variant="ghost" testId={`dock-lineage-main-${thread.id}`} label={`Open in main: ${title}`} onClick={() => openThreadInMain(thread.id, owner.machineId)}>Open in main</Button>
    <Button size="sm" testId={`dock-lineage-side-${thread.id}`} label={`Open on side: ${title}`} onClick={() => openSideThread(owner.id, thread.id)}>Open on side</Button>
  </>
}

const RelatedRow = memo(function RelatedRow({ owner, thread, relation }: { owner: Owner; thread: Thread; relation: string }) {
  const t = useTheme()
  return <div testId={`dock-lineage-${thread.id}`} style={{ display: 'flex', alignItems: 'center', gap: 4, paddingLeft: 14, paddingRight: 10, paddingTop: 6, paddingBottom: 6 }}>
    <div style={{ display: 'flex', flexDirection: 'column', flexGrow: 1, flexShrink: 1, minWidth: 0 }}>
      <Label color={t.text} size={13} lineHeight={18} truncate>{thread.title || 'Untitled'}</Label>
      <Label color={t.textSecondary} size={12} lineHeight={16}>{relation}</Label>
    </div>
    <OpenActions owner={owner} thread={thread} />
  </div>
})

const railBits = (continues: boolean[]) => continues.reduce((bits, on, level) => (on ? bits | (1 << level) : bits), 0)
/** Tree connectors (`../tree`): a level-L parent's stem runs under its 22px mark (x = 42 + 24·L), ticks stop 3px short of
 *  the child's mark and a child with children of its own wears its chevron on the junction. */
function agentTree(depth: number, last: boolean, rails: number, open: boolean, toggle: boolean): TreeShape {
  const stem = (level: number) => 42 + level * 24
  const outer: number[] = []
  for (let level = 0; level < depth - 1; level++) if (rails & (1 << level)) outer.push(stem(level))
  return {
    anchor: 17,
    rails: outer,
    ...(depth > 0 ? { branch: { x: stem(depth - 1), joint: toggle ? 'toggle' : 'node', last, tickEnd: 31 + depth * 24 - TICK_GAP } } : {}),
    ...(open ? { below: { x: stem(depth), from: 28 + TICK_GAP } } : {}),
  }
}

const AgentRow = memo(function AgentRow({ row, fresh, last, rails, detailOpen, owner, onToggleTree, onToggleDetail, onRemove }: {
  row: LineageRow<Thread>; fresh: boolean; last: boolean; rails: number; detailOpen: boolean; owner: Owner
  onToggleTree: (id: string, open: boolean) => void; onToggleDetail: (id: string) => void; onRemove: (thread: Thread) => void
}) {
  const t = useTheme()
  const { thread, childCount, depth, open } = row
  const state = agentState({ thread }, useNav((s) => s.pending[thread.id]?.own))
  const [busy, setBusy] = useState(false)
  const [error, setError] = useState<Failure | null>(null)
  const [expanded, setExpanded] = useState(false)
  const [allFiles, setAllFiles] = useState(false)
  const info = thread.delegation
  const result = info?.result ?? thread.subagent?.result ?? ''
  const clamp = resultNeedsClamp(result)
  const level = Math.min(depth, 3)
  const shape = useMemo(() => agentTree(level, last, rails, open && childCount > 0, childCount > 0), [level, last, rails, open, childCount])
  // A working child ticks on the shared second clock (as the composer tray does); a settled one stops at its end.
  const working = state.phase === 'working' || state.phase === 'waiting'
  const ended = working ? null : childEndedAt(thread) ?? Date.parse(thread.updated_at)
  const role = info ? delegationRoleLabel(info.role) : thread.subagent?.agent_type || 'Helper thread'
  const stop = async () => {
    setBusy(true); setError(null)
    try {
      const client = requireThreadClient(owner.id, owner.machineId)
      if (thread.subagent) await client.call('tasks.stop', { thread_id: thread.id })
      else await client.call('threads.interrupt', { thread_id: thread.id, seen_through: thread.last_seq })
    } catch (e) { setError(failure('stop the agent', e)) } finally { setBusy(false) }
  }
  return <Rise kind="row" play={fresh}><div style={{ position: 'relative', paddingLeft: 6, paddingRight: 6, paddingBottom: 1 }}>
    <div style={{ display: 'flex', minHeight: 62, alignItems: 'flex-start', paddingTop: 6, paddingBottom: 6, paddingLeft: 3 + level * 24, paddingRight: 6, borderRadius: 10, hover: { backgroundColor: t.buttonSecondaryHover } }}>
      <div style={{ position: 'relative', left: level > 0 ? -2 : 0, width: 22, flexShrink: 0 }}>
        {childCount > 0 && <TreeToggle open={open} onClick={() => onToggleTree(thread.id, !open)} testId={`dock-agent-tree-${thread.id}`} />}
      </div>
      <div role="button" testId={`dock-agent-${thread.id}`} tabIndex={0} aria-label={thread.title || 'Untitled agent'} aria-expanded={detailOpen}
        onClick={() => onToggleDetail(thread.id)} onKeyDown={e => { if (e.key === 'enter' || e.key === 'space') onToggleDetail(thread.id) }}
        style={{ display: 'flex', alignItems: 'flex-start', gap: 8, flexGrow: 1, minWidth: 0, cursor: 'pointer', borderRadius: 6, focusVisible: { outlineWidth: 2, outlineColor: t.v('--ring') } }}>
        <div style={{ display: 'flex', alignItems: 'center', justifyContent: 'center', width: 22, height: 22, flexShrink: 0, borderRadius: 6, backgroundColor: t.buttonSecondary }}><ProviderMark kind={thread.provider.kind} size={12} /></div>
        <div style={{ display: 'flex', flexDirection: 'column', gap: 3, flexGrow: 1, minWidth: 0 }}>
          <Label color={ink(t, 0.9)} size={13} lineHeight={20} truncate>{thread.title || 'Untitled'}</Label>
          <div style={{ display: 'flex', alignItems: 'center', gap: 5, minWidth: 0 }}>
            {/* The phase glyph and word cross-swap (`t-icon-swap`, `t-text-swap`) when a child finishes, fails or waits. */}
            <SwapOnChange kind="icon" active={state.phase} style={{ width: 12, height: 12, flexShrink: 0 }}>
              {state.phase === 'working' ? <WorkingGlyph size={12} /> : <Icon source={state.phase === 'done' ? N.check : state.phase === 'failed' ? N.info : N.clock} size={12} color={state.phase === 'failed' ? t.red : muted(t, 0.7)} />}
            </SwapOnChange>
            <SwapOnChange active={state.word} style={{ flexGrow: 1, minWidth: 0, justifyContent: 'flex-start' }} innerStyle={{ flexGrow: 1, minWidth: 0, justifyContent: 'flex-start' }} leavingStyle={{ right: 0 }}>
              <Label color={state.phase === 'failed' ? t.red : muted(t, 0.85)} size={11} truncate>{`${state.word} · ${role}${thread.model ? ` · ${modelLabel(thread.model)}` : ''}`}</Label>
            </SwapOnChange>
          </div>
          {info && <Label color={muted(t, 0.7)} size={10} truncate>{`${workspaceLabel(info)}${info.diffstat ? ` · ${diffstatLabel(info.diffstat)}` : ''}`}</Label>}
        </div>
        <Elapsed startedAt={childStartedAt(thread)} endedAt={ended} color={muted(t, 0.6)} />
        <Chevron open={detailOpen} color={muted(t, 0.6)} size={12} />
      </div>
    </div>
    <Collapse open={detailOpen}><div style={{ display: 'flex', flexDirection: 'column', gap: 6, paddingLeft: 50 + level * 24, paddingRight: 10, paddingBottom: 10 }}>
      {info?.error && <Label color={t.red} size={12}>{info.error}</Label>}
      {result ? <>
        <Label color={muted(t, 0.65)} size={11}>Result</Label>
        <FencedMarkdown threadId={owner.id} style={{ userSelect: 'text' }} source={clamp && !expanded ? graphemePrefix(result.split('\n').slice(0, 8).join('\n'), 720) : result} theme={cachedMarkdownTheme(t)} />
        {clamp && <Button variant="ghost" size="sm" style={{ alignSelf: 'flex-start' }} onClick={() => setExpanded(!expanded)}>{expanded ? 'Show less' : 'Show more'}</Button>}
      </> : <Label color={muted(t, 0.8)} size={12}>{state.phase === 'working' || state.phase === 'waiting' ? 'The result comes back to this thread when the agent finishes.' : 'Open the thread to see its work.'}</Label>}
      {info?.branch && <Label color={muted(t, 0.8)} size={11}>{`Branch · ${info.branch}`}</Label>}
      {info?.head_commit && <Label color={muted(t, 0.8)} size={11}>{`Commit · ${info.head_commit.slice(0, 7)}`}</Label>}
      {!!info?.owns?.length && <Label color={muted(t, 0.8)} size={11}>{`Owns · ${info.owns.join(', ')}`}</Label>}
      {!!info?.files_touched?.length && <>
        <Label color={muted(t, 0.65)} size={11}>{`Files touched · ${info.files_touched.length}`}</Label>
        <code style={{ userSelect: 'text' }} code={(allFiles ? info.files_touched : info.files_touched.slice(0, 6)).join('\n')} theme={cachedMarkdownTheme(t)} showLineNumbers={false} />
        {info.files_touched.length > 6 && <Button variant="ghost" size="sm" style={{ alignSelf: 'flex-start' }} onClick={() => setAllFiles(!allFiles)}>{allFiles ? 'Show fewer' : `Show all ${info.files_touched.length} files`}</Button>}
      </>}
      {!!info?.conflicts?.length && <Label color={t.warning} size={11}>{`${info.conflicts.length} ownership conflicts · open the thread for details`}</Label>}
      <ErrorLine error={error?.error} action={error?.action} retry={() => void stop()} />
      <div style={{ display: 'flex', flexWrap: 'wrap', gap: 4 }}>
        <OpenActions owner={owner} thread={thread} />
        <Button size="sm" testId={`dock-agent-pin-${thread.id}`} onClick={() => pinChildThread(owner.id, thread)}>Pin as tab</Button>
        {state.canStop && <Button size="sm" danger busy={busy} onClick={() => void stop()}>{busy ? 'Stopping…' : 'Stop'}</Button>}
        {canRemoveWorktree(info) && <Button size="sm" danger onClick={() => onRemove(thread)}>Remove worktree</Button>}
      </div>
    </div></Collapse>
    <TreeLines shape={shape} />
  </div></Rise>
})

/** The tree's expand toggle: a 22 px ghost button whose chevron turns with the children it reveals (`DisclosureChevron`, 220 ms). */
function TreeToggle({ open, onClick, testId }: { open: boolean; onClick: () => void; testId: string }) {
  const t = useTheme()
  return <IconButton testId={testId} icon={A.agentsToggle} motion="agentsToggle" label={open ? 'Collapse agents' : 'Expand agents'} size="sm" onClick={onClick}>
    <Chevron open={open} size={14} color={t.iconSecondary} />
  </IconButton>
}

