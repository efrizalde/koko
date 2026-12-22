import { useEffect, useMemo, useState } from 'react'
import { splitTaskBody, STATUS_LABEL } from '@/state/tasksModel'
import { PR_STATE_WORDS, resolvePrStateKind } from '../../../../packages/koko-client/src/pullRequests.ts'
import type { Block } from '../../../../packages/koko-client/src/transcript.ts'
import type { GitStatus, Project, TaskItem, Thread } from '../../../../packages/koko-client/src/types.ts'
import { useRuntimeTasks } from '../dock/Activity.tsx'
import { openLinkedItem } from '../dock/LinkedItems.tsx'
import { chooseTab, setDock } from '../dock/store.ts'
import { glyph } from '../icons.tsx'
import { Button } from '../kit/Button.tsx'
import { TextField } from '../kit/Field.tsx'
import { IconButton } from '../kit/IconButton.tsx'
import { foreignOwner, pinForeignOwner } from '../machines/federated.ts'
import { N } from '../nav/glyphs.ts'
import { goPage } from '../nav/history.ts'
import { Tip } from '../nav/overlay.tsx'
import { problemLine } from '../problems/describe.ts'
import { prCall } from '../pulls/client.ts'
import { hasPullRequests } from '../pulls/list/model.ts'
import { openUrl } from '../pulls/PrStates.tsx'
import { githubIssue, reviewLink, reviewRepo } from '../pulls/tabTargets.ts'
import { load, save } from '../shell/persist.ts'
import { getFocusedPaneId, ownProjectId, threadClientOrNull, useApp, useMachineView, useThreadLive } from '../state.ts'
import { openTabFromPane } from '../tabs/open.ts'
import { statusGlyphSource } from '../tasks/Glyphs.tsx'
import { openTask, refreshTasks, upsert, useTasks } from '../tasks/store.ts'
import { clockDuration, Label, useTheme } from '../ui.tsx'
import { column, row } from '../usage/controls.tsx'
import { DetailRow, DetailSection, EmptyDetail } from './detailParts.tsx'
import { closeEnvironmentPanel } from './store.ts'
import { A } from '../motion/actionGlyphs.ts'

interface Props { thread: Thread; machineId?: string; scope: string }
interface Step { text: string; status: string; duration?: number; onClick?: () => void }

function latestPlan(blocks: Block[]) {
  for (let i = blocks.length - 1; i >= 0; i--) {
    const block = blocks[i]!
    if (block.kind === 'session_cleared') break
    if (block.kind !== 'tool' || block.origin.kind !== 'root' || block.call.parent_id || block.isError) continue
    if (!/^(?:update[_-]?plan|plan|todo(?:[_-]?write)?)$/i.test(block.call.name)) continue
    const input = block.call.input
    if (!input || typeof input !== 'object') continue
    const { plan, todos, entries } = input as Record<string, unknown>
    const items = plan ?? todos ?? entries
    if (Array.isArray(items)) return items as unknown[]
  }
}

function planSteps(items: unknown[]): Step[] {
  const steps: Step[] = []
  for (const item of items) {
    if (!item || typeof item !== 'object') continue
    const { step, content, text, status, durationMs } = item as Record<string, unknown>
    const label = step ?? content ?? text
    if (typeof label !== 'string' || !label.trim()) continue
    const state = String(status).toLowerCase().replace(/[_-]/g, '')
    steps.push({ text: label.trim(), status: state === 'inprogress' || state === 'running' ? 'Running' : state === 'completed' || state === 'done' ? 'Done' : 'Pending', duration: typeof durationMs === 'number' ? durationMs : undefined })
  }
  return steps
}

export function TasksDetails(props: Props) {
  const plan = useApp(s => s.open.thread?.id === props.thread.id ? latestPlan(s.open.blocks) : undefined)
  const steps = useMemo(() => plan && planSteps(plan), [plan])
  if (steps?.length) return <Steps scope={props.scope} steps={steps} />
  return <RuntimeSteps {...props} />
}

function RuntimeSteps(props: Props) {
  const { thread, machineId, scope } = props
  const { tasks, loaded, error, retry } = useRuntimeTasks(thread.id)
  const live = useThreadLive(thread.id, machineId)
  const connected = useApp(s => s.status === 'open')
  const activity = () => { closeEnvironmentPanel(); chooseTab(thread.id, 'activity'); setDock(thread.id, { open: true }, machineId) }
  if (tasks.length) return <Steps scope={scope} steps={tasks.map(task => ({
    text: task.title, status: task.status === 'completed' ? 'Done' : task.status[0]!.toUpperCase() + task.status.slice(1),
    duration: task.stats.duration_ms ?? undefined, onClick: activity,
  }))} />
  if (!live || (!machineId && !connected)) return <EmptyDetail id="tasks" message="Reconnect to see tasks" />
  if (!loaded && !error) return <EmptyDetail id="tasks" message="Loading tasks…" />
  if (error) return <Steps scope={scope} steps={[]} message={problemLine(error, { action: 'load tasks' })} retry={retry} />
  return machineId ? <RemoteTasks {...props} machineId={machineId} /> : <LocalTasks {...props} />
}

function relevant(task: TaskItem, threadId: string) {
  return task.created_by_thread === threadId || task.runs.some(run => run.thread_id === threadId)
}

function LocalTasks({ thread, scope }: Props) {
  const tasks = useTasks(s => s.tasks)
  const loaded = useTasks(s => s.loaded)
  const error = useTasks(s => s.error)
  const related = useMemo(() => Object.values(tasks).filter(task => relevant(task, thread.id) && !foreignOwner('tasks', task.id)), [tasks, thread.id])
  if (error) return <Steps scope={scope} steps={[]} message={problemLine(error.error, { action: 'load tasks' })} retry={refreshTasks} />
  if (!loaded) return <EmptyDetail id="tasks" message="Loading tasks…" />
  return <ProjectSteps scope={scope} tasks={related} />
}

function RemoteTasks({ thread, scope, machineId }: Props & { machineId: string }) {
  const [tasks, setTasks] = useState<TaskItem[]>()
  const [error, setError] = useState<string>()
  const [generation, setGeneration] = useState(0)
  const refresh = () => setGeneration(n => n + 1)
  useEffect(() => {
    const client = threadClientOrNull(thread.id, machineId)
    if (!client) { setError('Machine offline'); return }
    let active = true
    setError(undefined)
    const off = client.onNotification('tasks.items.changed', refresh)
    void client.call('tasks.items.list', {}).then(result => {
      if (active) setTasks(result.tasks.filter(task => relevant(task, thread.id)))
    }, e => { if (active) setError(problemLine(e, { action: 'load tasks' })) })
    return () => { active = false; off() }
  }, [thread.id, machineId, generation])
  if (error) return <Steps scope={scope} steps={[]} message={error} retry={refresh} />
  if (!tasks) return <EmptyDetail id="tasks" message="Loading tasks…" />
  return <ProjectSteps scope={scope} tasks={tasks} machineId={machineId} />
}

function ProjectSteps({ tasks, scope, machineId }: Pick<Props, 'scope' | 'machineId'> & { tasks: TaskItem[] }) {
  if (!tasks.length) return <EmptyDetail id="tasks" message="No tasks for this thread" />
  const steps: Step[] = []
  for (const task of tasks) {
    const onClick = () => {
      if (machineId) { pinForeignOwner('tasks', task.id, machineId); upsert(task) }
      closeEnvironmentPanel()
      if (!openTabFromPane(getFocusedPaneId(), { kind: 'task', id: task.id })) { openTask(task.id); goPage('tasks') }
    }
    const criteria = splitTaskBody(task.body).criteria
    if (criteria.length) {
      for (const c of criteria) steps.push({ text: `${task.key} ${c.text}`, status: c.checked ? 'Done' : 'Pending', onClick })
    } else steps.push({ text: `${task.key} ${task.title}`, status: STATUS_LABEL[task.status], onClick })
  }
  return <Steps scope={scope} steps={steps} />
}

function Steps({ scope, steps, message, retry }: { scope: string; steps: Step[]; message?: string; retry?: () => void }) {
  const t = useTheme()
  const [all, setAll] = useState(false)
  const done = steps.reduce((n, step) => n + Number(step.status === 'Done'), 0)
  const current = steps.find(s => s.status === 'Running') ?? steps.find(s => s.status !== 'Done')
  const visible = all || steps.length === 1 ? steps : current ? [current] : []
  return <DetailSection id="tasks" title="Tasks" scope={scope} defaultOpen={!steps.length || done !== steps.length} summary={steps.length ? `${done}/${steps.length}` : undefined}>
    {!visible.length && <DetailRow label={message ?? (steps.length ? 'All done' : 'No tasks for this thread')} icon={retry ? N.refresh : steps.length ? N.check : undefined} onClick={retry} tooltip={retry ? `${message} Click to retry.` : undefined} />}
    {visible.map((step, i) => {
      const failed = ['Failed', 'Stopped', 'Interrupted', 'Canceled'].includes(step.status)
      const icon = step.status === 'Done' ? N.check : failed ? N.alert : statusGlyphSource(step.status === 'Running' ? 'running' : 'todo', t).svg
      const detail = step.duration != null ? clockDuration(step.duration) : !['Done', 'Pending', 'To do', 'Running'].includes(step.status) ? step.status : null
      return <DetailRow key={i} testId={`environment-task-${i}`} icon={icon} label={step.text} tooltip={`${step.status}: ${step.text}`} onClick={step.onClick}
        trailing={detail && <Label color={t.textSecondary} size={12}>{detail}</Label>} />
    })}
    {steps.length > 1 && <DetailRow testId="environment-tasks-more" icon={all ? N.chevronDown : N.chevronRight} label={all ? 'Show less' : `Show all ${steps.length} tasks`} onClick={() => setAll(!all)} />}
  </DetailSection>
}

interface Link { remote: string; number: number; kind: 'pulls' | 'issues'; url: string }
interface Detail { repo?: string; title: string; meta: string }
type LinkPrefs = { added: string[]; hidden: string[] }

function parseLink(url: string): Link | null {
  const pull = reviewLink(url)
  if (pull && pull.remote.split('/').length > 2) {
    const suffix = pull.remote.startsWith('bitbucket.org/') ? 'pull-requests' : '-/merge_requests'
    return { ...pull, kind: 'pulls', url: 'https://' + [pull.remote, suffix, pull.number].join('/') }
  }
  const link = pull ?? githubIssue(url)
  if (!link || !/^[\w.-]+\/[\w.-]+$/.test(link.remote)) return null
  return { ...link, kind: pull ? 'pulls' : 'issues', url: `https://github.com/${link.remote}/${pull ? 'pull' : 'issues'}/${link.number}` }
}

function transcriptLinks(blocks: Block[]) {
  const links = new Set<string>()
  const add = (url: string) => { const link = parseLink(url); if (link) links.add(link.url) }
  for (let i = blocks.length - 1; i >= 0; i--) {
    const block = blocks[i]!
    if (block.kind === 'pull_request') add(block.link.url)
    if (block.kind !== 'user') continue
    for (const part of block.message.parts) {
      if (part.type === 'pull_request_reference') add(part.url)
      if (part.type === 'text') for (const match of part.text.matchAll(/https:\/\/[\w.-]+(?::\d+)?(?:\/[\w.-]+){2,}\/(?:pull|issues|-\/merge_requests|pull-requests)\/[1-9]\d*\b/gi)) add(match[0])
    }
  }
  return links
}

async function lookup(project: Project, machine: string | undefined, link: Link): Promise<Detail | null> {
  let repo: string | undefined
  if (project.kind === 'group') {
    const { members } = await prCall(project.id, 'projects.members.status', { project_id: project.id }, machine)
    repo = members.find(member => member.status === 'ok' && reviewRepo(member.remote_url) === link.remote)?.path
    if (!repo) return null
  } else if (project.repo?.remote && reviewRepo(project.repo.remote) !== link.remote) return null
  const params = { project_id: project.id, number: link.number, repo }
  const result = link.kind === 'pulls' ? await prCall(project.id, 'github.pr.detail', params, machine) : await prCall(project.id, 'github.issue.detail', params, machine)
  const item = 'pull_request' in result ? result.pull_request : result.issue
  if (parseLink(item.url)?.url !== link.url) return null
  const status = 'head' in item ? PR_STATE_WORDS[resolvePrStateKind(item, item.merge_state_status)] : item.state === 'OPEN' ? 'Open' : 'Closed'
  const comments = 'comment_count' in result && result.comment_count ? `${result.comment_count} ${result.comment_count === 1 ? 'comment' : 'comments'}` : null
  return { repo, title: item.title, meta: [status, item.author, comments, link.remote].filter(Boolean).join(' · ') }
}

export function LinkedDetails(props: Props & { showEmpty: boolean; git: GitStatus | null }) {
  const projectId = props.thread.coordinator_project_id ?? ownProjectId(props.thread)
  const local = useApp(s => props.machineId ? undefined : s.projects.find(p => p.id === projectId))
  const { projects } = useMachineView()
  let project = local
  if (props.machineId) for (const logical of projects) {
    project = logical.instances.find(i => i.machineId === props.machineId && i.project.id === projectId)?.project
    if (project) break
  }
  const live = useThreadLive(props.thread.id, props.machineId)
  const connected = useApp(s => s.status === 'open')
  const selectLinks = useMemo(() => {
    let first: string | undefined
    let latest: Block | undefined
    let links = new Set<string>()
    return (blocks: Block[]) => {
      let i = blocks.length - 1
      while (i >= 0 && blocks[i]!.kind !== 'user' && blocks[i]!.kind !== 'pull_request') i--
      if (latest !== blocks[i] || first !== blocks[0]?.id) {
        first = blocks[0]?.id
        latest = blocks[i]
        links = transcriptLinks(blocks)
      }
      return links
    }
  }, [])
  const detected = useApp(s => selectLinks(s.open.thread?.id === props.thread.id ? s.open.blocks : []))
  const key = `koko.env.links.${props.scope}.${projectId}`
  const [prefs, setPrefs] = useState(() => load<LinkPrefs>(key, { added: [], hidden: [] }))
  const [editing, setEditing] = useState(false)
  const [all, setAll] = useState(false)
  const [revision, setRevision] = useState(0)
  const [latest, setLatest] = useState<{ url: string; detail: Detail }>()
  const links = new Set(prefs.added)
  const addPull = (url?: string) => {
    const link = url && parseLink(url)
    if (link) links.add(link.url)
  }
  if (props.git?.repos?.length) {
    for (const repo of props.git.repos) if (repo.included) addPull(repo.pull_request?.url)
  } else addPull(props.git?.pull_request?.url)
  for (const url of detected) links.add(url)
  const urls = [...links].filter(url => !prefs.hidden.includes(url))
  const canLink = !!project && hasPullRequests(project) && live && (!!props.machineId || connected)
  if (!urls.length && (!canLink || (!props.showEmpty && !editing))) return <EmptyDetail id="links" message="No linked issues or pull requests" />
  const update = (url: string, detail?: Detail) => {
    const current = load<LinkPrefs>(key, { added: [], hidden: [] })
    const next = { added: current.added.filter(item => item !== url), hidden: current.hidden.filter(item => item !== url) }
    if (detail) { next.added.unshift(url); setLatest({ url, detail }); setEditing(false) }
    else { next.hidden.push(url); if (latest?.url === url) setLatest(undefined) }
    save(key, next)
    setPrefs(next)
  }
  const add = <DetailRow icon={N.plus} label="Link a pull request or issue" testId="environment-link-add" onClick={() => setEditing(true)} />
  if (!urls.length && canLink && project) return editing
    ? <LinkForm project={project} machine={props.machineId} urls={urls} add={update} cancel={() => setEditing(false)} />
    : add
  return <DetailSection id="linked" scope={props.scope} title="Linked items" summary={urls.length ? String(urls.length) : undefined}>
    {editing && project && canLink && <LinkForm project={project} machine={props.machineId} urls={urls} add={update} cancel={() => setEditing(false)} />}
    {!editing && canLink && <div style={{ ...row, gap: 0 }}>
      <div style={{ ...column, flexGrow: 1, flexBasis: 0 }}>
        {add}
      </div>
      {!!urls.length && <Tip label="Refresh linked items"><IconButton label="Refresh linked items" size="sm" testId="environment-links-refresh" icon={A.refreshLinkedItems} onClick={() => { setLatest(undefined); setRevision(n => n + 1) }} /></Tip>}
    </div>}
    {(all ? urls : urls.slice(0, 1)).map(url => {
      const link = parseLink(url)
      return link && <LinkedRow key={`${revision}:${url}`} {...props} project={canLink ? project : undefined} link={link} initial={latest?.url === url ? latest.detail : undefined} unlink={() => update(url)} />
    })}
    {urls.length > 1 && <DetailRow testId="environment-links-more" icon={all ? N.chevronDown : N.chevronRight} label={all ? 'Show less' : `Show ${urls.length - 1} more`} onClick={() => setAll(!all)} />}
  </DetailSection>
}

function LinkForm({ project, machine, urls, add, cancel }: { project: Project; machine?: string; urls: string[]; add: (url: string, detail: Detail) => void; cancel: () => void }) {
  const t = useTheme()
  const [text, setText] = useState('')
  const [error, setError] = useState<string>()
  const [pending, setPending] = useState<Link>()
  useEffect(() => {
    if (!pending) return
    let active = true
    void lookup(project, machine, pending).then(detail => {
      if (!active) return
      if (detail) add(pending.url, detail)
      else { setError('Use a link from this project’s repository.'); setPending(undefined) }
    }, e => { if (active) { setError(problemLine(e, { action: 'find this item' })); setPending(undefined) } })
    return () => { active = false }
  }, [project, machine, pending])
  const submit = () => {
    if (pending) return
    const link = parseLink(text)
    if (!link) return setError('Paste a PR, MR or GitHub issue URL.')
    if (urls.includes(link.url)) return setError('This item is already linked.')
    setError(undefined)
    setPending(link)
  }
  return <div style={{ ...column, padding: 6, gap: 4 }}>
    <Label size={12} color={t.textSecondary}>PR, MR or GitHub issue URL</Label>
    <div style={{ ...row, gap: 4 }}>
      <TextField testId="environment-link-url" autoFocus size="sm" label="PR, MR or GitHub issue URL" value={text} onChange={value => { setText(value); setError(undefined) }} shell={{ flexGrow: 1, minWidth: 0 }} disabled={!!pending} invalid={!!error} onSubmit={submit} onKeyDown={e => { if (e.key === 'escape') cancel() }} />
      <Tip label="Cancel linking"><IconButton size="sm" label="Cancel linking" testId="environment-link-cancel" icon={N.x} onClick={cancel} /></Tip>
      <Button testId="environment-link-submit" size="sm" busy={!!pending} disabled={!text.trim() || !!pending} onClick={submit}>Link</Button>
    </div>
    {error && <Label color={t.red} size={12}>{error}</Label>}
  </div>
}

function LinkedRow({ thread, machineId, project, link, initial, unlink }: Props & { project?: Project; link: Link; initial?: Detail; unlink: () => void }) {
  const [detail, setDetail] = useState<Detail | null | undefined>(initial)
  const [error, setError] = useState<string>()
  useEffect(() => {
    if (!project || initial) return
    let active = true
    setError(undefined)
    void lookup(project, machineId, link).then(result => { if (active) setDetail(result) }, e => { if (active) setError(problemLine(e, { action: 'refresh this link' })) })
    return () => { active = false }
  }, [project, machineId, link.url, initial])
  const pull = link.kind === 'pulls'
  const name = `${pull ? 'Pull request' : 'Issue'} #${link.number}`
  const title = detail ? `#${link.number} ${detail.title}` : name
  const meta = !project ? `${link.remote} · Offline` : error ?? detail?.meta ?? (detail === null ? `${link.remote} · Open in browser` : 'Loading details…')
  const open = () => {
    if (!project || !detail) return openUrl(link.url)
    closeEnvironmentPanel()
    openLinkedItem(thread.id, machineId, project.id, link.kind, { number: link.number, repo: detail.repo })
  }
  return <div style={{ ...row, gap: 0 }}>
    <div style={{ ...column, flexGrow: 1, flexBasis: 0 }}>
      <DetailRow icon={pull ? N.pullRequest : glyph('target-01')} label={title} detail={meta} tooltip={`${title} · ${meta}`} onClick={open} testId={`environment-linked-${link.kind}-${link.number}`} />
    </div>
    <Tip label={`Unlink ${name}`}><IconButton size="sm" icon={A.unlinkRepository} label={`Unlink ${name}`} testId={`environment-unlink-${link.kind}-${link.number}`} onClick={unlink} /></Tip>
  </div>
}
