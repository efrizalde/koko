import { useEffect, useMemo, useRef, useState } from 'react'
import { permanentMissKind, sharedNegativeCache } from '../../../../packages/koko-client/src/negativeCache.ts'
import { classifyPrError } from '../../../../packages/koko-client/src/prReview.ts'
import { asError, errorMessage, problemOf } from '../../../../packages/koko-client/src/problem.ts'
import type { PrListRepo, Project, PullRequest, Thread } from '../../../../packages/koko-client/src/types.ts'
import { Button } from '../kit/Button.tsx'
import { IconButton } from '../kit/IconButton.tsx'
import { SearchField } from '../kit/SearchField.tsx'
import { Segmented } from '../kit/Segmented.tsx'
import { N } from '../nav/glyphs.ts'
import { Menu, MenuItem } from '../nav/overlay.tsx'
import { prCall, PullMachine } from '../pulls/client.ts'
import { IssueDetail } from '../pulls/issues/IssueDetail.tsx'
import { IssueRow } from '../pulls/issues/IssueRow.tsx'
import { hasPullRequests, memberName } from '../pulls/list/model.ts'
import { PrListRow } from '../pulls/list/PrListRow.tsx'
import { Detail } from '../pulls/PrDetail.tsx'
import { PrLoading, Problem } from '../pulls/PrStates.tsx'
import { PR_SCROLL_LAYOUT } from '../pulls/scroll-layout.ts'
import { activeEnvironment } from '../shell/environment.ts'
import { load, save } from '../shell/persist.ts'
import { machineOfThreadId, ownProjectId, threadSyncKey, useApp, useMachineView, useThreadLive, type StateThread } from '../state.ts'
import { Label, useTheme } from '../ui.tsx'
import { column, row } from '../usage/controls.tsx'
import { appendLinkedIssues, LINKED_SORTS, linkedItemKey, linkedSortOf, matchingLinkedItems, restoreLinkedView, sortLinkedPulls, type LinkedItem, type LinkedSort, type LinkedView } from './linkedItemsModel.ts'
import { linkedItemsSpoken } from './linkedItemsSpoken.ts'
import { DockEmpty } from './parts.tsx'
import { chooseTab, setDock } from './store.ts'
import { A } from '../motion/actionGlyphs.ts'

const KINDS = [{ value: 'pulls', label: 'Pull requests' }, { value: 'issues', label: 'Issues' }]
const STATES = [{ value: 'open', label: 'Open' }, { value: 'closed', label: 'Closed' }, { value: 'all', label: 'All' }]
const LIMIT = 100

const viewKey = (scope: string, projectId: string) => `koko.dock.links.${scope}.${projectId}`
const targets = new Set<(key: string, view: LinkedView) => void>()

export function openLinkedItem(threadId: string, machine: string | undefined, projectId: string, kind: LinkedView['kind'], detail: NonNullable<LinkedView['detail']>) {
  const key = viewKey(threadSyncKey(threadId, machine), projectId)
  const saved = load<LinkedView | null>(key, null)
  const view: LinkedView = { kind, detail, state: saved?.state ?? 'open', sort: linkedSortOf(saved) }
  save(key, view)
  for (const target of targets) target(key, view)
  chooseTab(threadId, 'links')
  setDock(threadId, { open: true }, machine)
}

export function LinkedItems({ thread, width }: { thread: Thread; width: number }) {
  const machine = useApp(s => s.selectedId === thread.id ? s.selectedMachineId : machineOfThreadId(thread.id, (thread as StateThread).machineId))
  const projectId = thread.coordinator_project_id ?? ownProjectId(thread)
  const local = useApp(s => machine ? undefined : s.projects.find(p => p.id === projectId))
  const ready = useApp(s => s.listsLoaded)
  const connected = useApp(s => s.status === 'open')
  const live = useThreadLive(thread.id, machine)
  const scope = viewKey(threadSyncKey(thread.id, machine), projectId)
  if (!live || (!machine && !connected)) return <DockEmpty icon={N.pullRequest} title="Machine offline" body="Pull requests and issues will load when this machine reconnects." />
  if (!ready) return <PrLoading label="Loading project…" kind="list" />
  return <div {...PR_SCROLL_LAYOUT} testId="dock-links" style={{ ...column, flexGrow: 1, minWidth: 0, minHeight: 0 }}>
    <PullMachine.Provider value={machine}>
      {machine ? <RemoteProject key={scope} machine={machine} projectId={projectId} scope={scope} width={width} />
        : <Items key={scope} project={local} scope={scope} width={width} />}
    </PullMachine.Provider>
  </div>
}

function RemoteProject({ machine, projectId, scope, width }: { machine: string; projectId: string; scope: string; width: number }) {
  const { projects } = useMachineView()
  for (const logical of projects) {
    const match = logical.instances.find(i => i.machineId === machine && i.project.id === projectId)
    if (match) return <Items project={match.project} scope={scope} width={width} machine={machine} />
  }
  return <DockEmpty icon={N.pullRequest} title="Project unavailable" body="This machine no longer lists the thread’s project." />
}

interface ItemsProps { project: Project | undefined; scope: string; width: number; machine?: string }
function Items({ project, scope, width, machine }: ItemsProps) {
  if (!project || !hasPullRequests(project)) return <DockEmpty icon={N.pullRequest} title="No Git repository" body="Open a thread in a Git project to see its pull requests and issues." />
  return <Browser project={project} scope={scope} width={width} machine={machine} />
}

interface Page { items: LinkedItem[]; failures: PrListRepo[]; next?: number; error?: Error }

function Browser({ project, scope, width, machine }: ItemsProps & { project: Project }) {
  const t = useTheme()
  const [view, setView] = useState(() => restoreLinkedView(project, load<LinkedView | null>(scope, null)))
  const { kind, state, detail } = view
  const sort = linkedSortOf(view)
  const [query, setQuery] = useState('')
  const [focus, setFocus] = useState<string | null>(null)
  const [page, setPage] = useState<Page | null>(null)
  const [offset, setOffset] = useState<number | null>(detail ? null : 0)
  const noun = kind === 'pulls' ? 'pull requests' : 'issues'
  const update = (next: LinkedView) => { save(scope, next); setView(next) }
  // Refresh, a kind or state switch and going back are the user asking; the first read, a remount
  // and a reconnect are not. Only the asking kind bypasses a remembered miss below (#479).
  const explicitNext = useRef(false)
  const refresh = () => { explicitNext.current = true; setPage(null); setOffset(0); setFocus(null) }
  useEffect(() => {
    const openTarget = (key: string, next: LinkedView) => {
      if (key !== scope) return
      setView(restoreLinkedView(project, next))
      setQuery('')
      setPage(null)
      setOffset(null)
      setFocus(null)
    }
    targets.add(openTarget)
    return () => { targets.delete(openTarget) }
  }, [scope, project])
  useEffect(() => {
    if (offset === null) return
    let canceled = false
    // A deleted or denied repository answers the same on every remount and reconnect, so its
    // permanent miss is remembered for the shared window instead of re-probed (#479). The keys
    // match the pull requests and issues pages, so a miss one surface confirms spares the others.
    // Paging past the first page is the user asking and the repository already answered once.
    const explicit = explicitNext.current || offset > 0
    explicitNext.current = false
    const account = activeEnvironment().id
    const missKey = `${kind === 'pulls' ? 'pulls' : 'issues'}:${project.id}`
    const remembered = offset === 0 ? sharedNegativeCache.lookup(account, missKey, explicit) : null
    if (remembered) {
      const failure = Object.assign(Error(remembered.kind === 'permission' ? 'Permission denied' : 'No such repository'), {
        data: { problem: { kind: remembered.kind, detail: project.name } },
      })
      setPage({ items: [], failures: [], error: failure })
      setOffset(null)
      return
    }
    const probe = offset === 0 ? sharedNegativeCache.begin(account) : null
    const params = { project_id: project.id, state, limit: LIMIT }
    const request = kind === 'pulls' ? prCall(project.id, 'github.pr.list', params, machine)
      : prCall(project.id, 'github.issue.list', { ...params, offset }, machine)
    void request.then(result => {
      if (probe && activeEnvironment().id === account) sharedNegativeCache.forget(account, missKey)
      if (canceled) return
      const failures = result.repos?.filter(m => m.error && !m.skipped) ?? []
      if ('pull_requests' in result) setPage({ items: result.pull_requests, failures })
      else setPage(previous => ({
        items: offset && previous ? appendLinkedIssues(previous.items, result.issues) : result.issues,
        failures, next: result.has_more && result.issues.length ? offset + result.issues.length : undefined,
      }))
      setOffset(null)
    }, error => {
      // A rate limit reaches clients as a permission problem and a project with no remote is a
      // setup state, not a missing repository: neither is ever remembered.
      const miss = problemOf(error)?.subject === 'gh_rate_limit' || classifyPrError(errorMessage(error)) === 'no-remote'
        ? null : permanentMissKind(error)
      if (probe && miss) sharedNegativeCache.record(probe, missKey, miss)
      else if (probe && activeEnvironment().id === account) sharedNegativeCache.forget(account, missKey)
      if (canceled) return
      setPage(previous => ({ ...(previous ?? { items: [], failures: [] }), error: asError(error) }))
      setOffset(null)
    })
    return () => { canceled = true }
  }, [project.id, project.name, machine, kind, state, offset])
  const rows = useMemo(() => {
    if (!page) return []
    const ordered = kind === 'pulls' ? sortLinkedPulls(page.items.filter((item): item is PullRequest => 'head' in item), sort) : page.items
    return matchingLinkedItems(project, ordered, query)
  }, [page, project, query, kind, sort])
  const open = ({ number, repo }: LinkedItem) => update({ ...view, detail: { number, repo } })
  const back = () => { update({ ...view, detail: null }); if (!page) refresh() }
  if (detail) {
    const props = { ...detail, project, width, onBack: back }
    const key = `${scope}.${detail.repo ?? ''}:${detail.number}`
    return kind === 'issues' ? <IssueDetail key={key} {...props} /> : <Detail key={key} {...props} viewKey={key} onChanged={() => setPage(null)} />
  }
  const move = (at: number, key: string) => {
    const next = key === 'down' ? at + 1 : key === 'up' ? at - 1 : key === 'home' ? 0 : key === 'end' ? rows.length - 1 : -1
    if (rows[next]) setFocus(linkedItemKey(rows[next]))
  }
  const failure = page?.failures[0]
  const error = page?.error ?? (failure && { message: failure.error, data: { problem: failure.problem } })
  const emptyText = query.trim() ? `No matching ${noun}` : `No ${state === 'all' ? '' : state + ' '}${noun}`
  const spoken = linkedItemsSpoken({ query, noun, results: rows.length, loaded: !!page, failed: !!error, more: page?.next !== undefined, emptyText })
  return <>
    <div testId="dock-links-announcer" role="status" aria-live="polite" aria-label={spoken} style={{ position: 'absolute', left: 0, top: 0, width: 1, height: 1, opacity: 0, pointerEvents: 'none' }} />
    <div style={{ ...column, padding: 12, gap: 8, flexShrink: 0 }}>
      <div style={{ ...row, gap: 8 }}>
        <Segmented testId="dock-links-kind" size="sm" tone="neutral" aria-label="Project items" options={KINDS} value={kind} onChange={value => { update({ ...view, kind: value as LinkedView['kind'] }); setQuery(''); refresh() }} />
        <Label color={t.textSecondary} size={12} truncate style={{ flexGrow: 1, minWidth: 0 }}>{project.name}</Label>
        <IconButton testId="dock-links-refresh" label={`Refresh ${noun}`} icon={A.refreshLinks} motion="refreshLinks" disabled={offset !== null} onClick={refresh} />
      </div>
      <div style={{ ...row, gap: 8 }}>
        <Segmented testId="dock-links-state" size="sm" tone="neutral" aria-label="State" options={STATES} value={state} onChange={value => { update({ ...view, state: value as LinkedView['state'] }); refresh() }} />
        {kind === 'pulls' && <Menu testId="dock-links-sort" align="end" width={208} trigger={() => <Button testId="dock-links-sort-trigger" size="sm" chevron label={`Sort: ${LINKED_SORTS.find(s => s.value === sort)!.label}`}>Sort</Button>}>
          {LINKED_SORTS.map(option => <MenuItem key={option.value} id={option.value} testId={`dock-links-sort-${option.value}`} label={option.label} checked={sort === option.value} onSelect={() => { update({ ...view, sort: option.value as LinkedSort }); setFocus(null) }} />)}
        </Menu>}
        <div style={{ flexGrow: 1, minWidth: 0 }}><SearchField testId="dock-links-search" size="sm" width="100%" label={`Search ${noun}`} placeholder={`Search ${noun}`} value={query} onChange={text => { setQuery(text); setFocus(null) }} onKeyDown={e => { if (e.key === 'down') move(-1, 'down'); if (e.key === 'escape') setQuery('') }} onSubmit={() => { if (rows[0]) open(rows[0]) }} /></div>
      </div>
    </div>
    <virtual-list {...PR_SCROLL_LAYOUT} testId="dock-links-list" estimatedItemHeight={72} style={{ flexGrow: 1, minHeight: 0 }}>
      {!page && <div key="loading" style={{ padding: 20 }}><PrLoading kind="list" label={`Loading ${noun}…`} /></div>}
      {error && <div key="error" style={{ ...column, padding: 16, gap: 8 }}>
        {!!page?.failures.length && <Label color={t.textSecondary} size={13}>{page.failures.map(f => f.name).join(', ')}</Label>}
        <Problem error={error} projectId={project.id} noun={noun} refresh={refresh} />
      </div>}
      {page && !error && !rows.length && <div key="empty" testId="dock-links-empty" style={{ ...column, padding: 20, gap: 8, alignItems: 'flex-start' }}>
        <Label color={t.text} size={14} weight={500}>{emptyText}</Label>
        {query.trim() && <Button size="sm" onClick={() => setQuery('')}>Clear search</Button>}
      </div>}
      {rows.map((item, i) => {
        const id = linkedItemKey(item)
        const handlers = { selected: false, focused: focus === id, onFocus: () => setFocus(id), onOpen: () => open(item), onKey: (key: string) => move(i, key) }
        return 'head' in item ? <PrListRow key={id} item={{ project, pr: item }} {...handlers} />
          : <IssueRow key={id} issue={item} projectId={project.id} repoName={memberName(project, item.repo) ?? project.name} {...handlers} />
      })}
      {page?.next !== undefined && <div key="more" style={{ ...row, padding: 12, justifyContent: 'center' }}><Button testId="dock-links-more" size="sm" disabled={offset !== null} busy={offset !== null} onClick={() => setOffset(page.next!)}>Show more issues</Button></div>}
    </virtual-list>
  </>
}
