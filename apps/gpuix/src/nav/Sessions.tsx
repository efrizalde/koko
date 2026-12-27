// Server-side search, debounced 180ms. ↑/↓ browse; Enter resumes the selected session.
import { Working } from '../kit/Working.tsx'
import { problemSentence } from '../problems/sentence.ts'
import { useGpuix, type PublicInstance } from '@gpuix/react'
import { memo, useCallback, useEffect, useLayoutEffect, useMemo, useRef, useState } from 'react'
import { relativeTime } from '@/lib/format'
import type { KokoClient } from '../../../../packages/koko-client/src/client.ts'
import { providerDisplayName, type MachineId, type ProviderKind } from '../../../../packages/koko-client/src/types.ts'
import { Rise } from '../motion/kit.tsx'
import { localClient, machineOfProjectId, useApp, useMachineView } from '../state.ts'
import { useCurrentSpaceId } from '../spaces/current.ts'
import { Label, ProviderMark, useTheme } from '../ui.tsx'
import { useEscapeLayer } from '../kit/AlertDialog.tsx'
import { resumeSession } from './actions.ts'
import { N } from './glyphs.ts'
import { Dialog, DialogHeader, Menu, MenuItem, muted } from './overlay.tsx'
import { Kbd } from '../kit/Kbd.tsx'
import { Button } from '../kit/Button.tsx'
import { IconButton } from '../kit/IconButton.tsx'
import { PickerChip } from '../kit/PickerChip.tsx'
import { SearchField } from '../kit/SearchField.tsx'
import { collidingSessionLabels, LatestSessionRequests, SESSION_PAGE_SIZE, SESSION_PROVIDERS, SessionPager, SessionProjectIndex, selectedSessionIndex, type SessionCollisionLabel, type SessionRow } from './sessionPickerModel.ts'
import { sessionProjectId, useSessionSource } from './sessionSource.ts'
import { sessionsSpoken } from './sessionsSpoken.ts'
import { getNav, setNav, useNav, type NavState } from './store.ts'
import { A } from '../motion/actionGlyphs.ts'

type Scope = NonNullable<NavState['sessions']>
type Filters = { projectId: string | null; provider: ProviderKind | 'all'; q: string }
type Search = {
  scope: Scope
  filters: Filters
  client: KokoClient
  connection: KokoClient['info']
  machineId: MachineId | undefined
  ownProjectId: string | null
  pager: SessionPager
}
type Results = {
  search: Search
  page: number
  rows: readonly SessionRow[]
  errors: readonly { kind: ProviderKind; error: string }[]
  enter?: { from: number; kind: 'row' | 'pane' }
}
type Selection = { search: Search; page: number; key: string }
const EMPTY: readonly SessionRow[] = []

export function SessionsDialog() {
  const sessions = useNav((s) => s.sessions)
  const [requests] = useState(() => new LatestSessionRequests())
  if (!sessions) return null
  return <SessionPicker key={`${sessions.machineId ?? ''}:${sessions.projectId ?? ''}`} scope={sessions} requests={requests} />
}

function SessionPicker({ scope, requests }: { scope: Scope; requests: LatestSessionRequests }) {
  const t = useTheme()
  const { renderer } = useGpuix()
  const [query, setQuery] = useState('')
  const [filters, setFilters] = useState<Filters>(() => ({ projectId: scope.projectId, provider: 'all', q: '' }))
  const desired = useRef(filters)
  const { projectId, provider, q } = filters
  const source = useSessionSource(scope, projectId)
  const { client, machineId } = source
  const projects = useApp((s) => s.projects)
  const spaceId = useCurrentSpaceId()
  const machineView = useMachineView()
  const logical = useRef(machineView.projects)
  if (machineView.projects.length !== logical.current.length || machineView.projects.some((p, i) => p !== logical.current[i])) logical.current = machineView.projects
  const localId = machineView.machines.find((machine) => machine.isLocal)?.machineId
  const remoteProjects = (client ? client !== localClient() : machineId && machineId !== localId) ? logical.current : null
  const connection = client?.info ?? null
  const ownProjectId = useMemo(() => sessionProjectId(projectId, machineId), [projectId, machineId, connection, remoteProjects])
  const scopedProjects = useMemo(() => {
    if (!remoteProjects) return projects.filter((project) => !machineOfProjectId(project.id))
    const listed = new Map(projects.map((project) => [project.id, project]))
    return remoteProjects.flatMap((entry) => {
      const copy = entry.instances.find((instance) => instance.machineId === machineId)?.project
      if (!copy) return []
      const placement = listed.get(entry.primary.project.id)
      return [placement ? { ...copy, name: placement.name, space_id: placement.space_id } : copy]
    })
  }, [projects, remoteProjects, machineId])
  // A thread refresh also replaces the project objects. Keep the current page unless its lookup changed.
  const indexed = useRef(scopedProjects)
  const projectIndex = useMemo(() => {
    const previous = indexed.current
    if (previous.length !== scopedProjects.length || scopedProjects.some((project, i) => {
      const old = previous[i]!
      return old.id !== project.id || old.path !== project.path || old.name !== project.name || old.space_id !== project.space_id
    })) indexed.current = scopedProjects
    return indexed.current
  }, [scopedProjects])
  const folders = useMemo(() => new SessionProjectIndex(projectIndex), [projectIndex])
  const projectName = useMemo(() => projects.find((project) => project.id === scope.projectId)?.name ?? 'Current project', [projects, scope.projectId])
  const statuses = useMemo(() => new Map(source.providers.map((status) => [status.kind, status])), [source.providers])
  const kindsMask = SESSION_PROVIDERS.reduce((mask, kind, i) =>
    statuses.get(kind)?.available && (provider === 'all' || provider === kind) ? mask | (1 << i) : mask, 0)
  const [revision, setRevision] = useState(0)
  const search = useMemo<Search | null>(() => {
    if (!client || source.loading || source.error || !kindsMask) return null
    const kinds = SESSION_PROVIDERS.filter((_, i) => kindsMask & (1 << i))
    return { scope, filters, client, connection, machineId, ownProjectId, pager: new SessionPager(kinds, (session) => folders.row(session, spaceId)) }
  }, [client, connection, source.loading, source.error, kindsMask, scope, filters, machineId, ownProjectId, folders, spaceId, revision])
  const currentSearch = useRef<Search | null>(null)
  const pending = useRef<Search | null>(null)
  const [loadingSearch, setLoadingSearch] = useState<Search | null>(null)
  const [results, setResults] = useState<Results | null>(null)
  const result = results?.search === search ? results : null
  const pageIndex = result?.page ?? 0
  const visible = result?.rows ?? EMPTY
  const [selection, setSelection] = useState<Selection | null>(null)
  const active = selectedSessionIndex(visible, selection && selection.search === search && selection.page === pageIndex ? selection.key : undefined)
  const selected = visible[active]
  const collisionLabels = useMemo(() => collidingSessionLabels(visible), [visible])
  const displayed = useRef<{ search: Search; page: number; rows: readonly SessionRow[]; key?: string } | null>(null)
  const listRef = useRef<PublicInstance | null>(null)
  const [rowRefs] = useState(() => new Map<string, PublicInstance>())
  const openingRef = useRef<Search | null>(null)
  const [opening, setOpening] = useState<string | null>(null)
  const [resumeError, setResumeError] = useState<{ search: Search; key: string; text: string } | null>(null)
  const [popup, setPopup] = useState<'agent' | 'project' | null>(null)
  useEscapeLayer(popup !== null)

  const close = () => { if (getNav().sessions === scope) setNav({ sessions: null }) }
  const isCurrent = useCallback((s: Search) =>
    currentSearch.current === s && desired.current === s.filters && getNav().sessions === s.scope
    && s.client.status === 'open' && s.client.info === s.connection, [])
  useLayoutEffect(() => {
    currentSearch.current = search
    return () => { currentSearch.current = null }
  }, [search])
  useLayoutEffect(() => {
    const before = displayed.current
    displayed.current = search ? { search, page: pageIndex, rows: visible, key: before?.search === search && before.page === pageIndex ? before.key : undefined } : null
  }, [search, pageIndex, visible])
  useLayoutEffect(() => {
    if (listRef.current) renderer?.scrollTo?.(listRef.current.id, 0, 0)
  }, [search, pageIndex, renderer])

  const loadPage = useCallback(async (s: Search, target: number) => {
    if (!isCurrent(s) || pending.current === s) return
    pending.current = s
    setLoadingSearch(s)
    const current = () => isCurrent(s)
    try {
      await s.pager.load((kind, cursor) => requests.request(kind, current, () =>
        s.client.call('sessions.list', { provider: kind, project_id: s.ownProjectId, query: s.filters.q, cursor })), current)
      if (!current()) return
      const page = s.pager.page(target) ? target : s.pager.lastPage
      const rows = s.pager.page(page) ?? EMPTY
      const before = displayed.current
      const from = before?.search === s && before.page === page ? before.rows.length : 0
      const arrived = rows.length - from
      if (before?.page !== page) {
        displayed.current = null
        setSelection(null)
      }
      setResults({
        search: s,
        page,
        rows,
        errors: [...s.pager.errors].map(([kind, error]) => ({ kind, error: problemSentence(error, { action: 'list the sessions' }) })),
        enter: before?.rows.length && arrived > 0 && arrived <= 12 ? { from, kind: arrived <= 3 ? 'row' : 'pane' } : undefined,
      })
    } finally {
      if (pending.current === s) pending.current = null
      if (current()) setLoadingSearch(null)
    }
  }, [isCurrent, requests])
  useEffect(() => {
    if (!search) return
    const timer = setTimeout(() => void loadPage(search, 0), q ? 180 : 0)
    return () => clearTimeout(timer)
  }, [search, q, loadPage])

  const changeFilters = (patch: Partial<Filters>) => {
    if (openingRef.current) return
    const before = desired.current
    const next = { ...before, ...patch }
    if (next.projectId === before.projectId && next.provider === before.provider && next.q === before.q) return
    desired.current = next
    setFilters(next)
  }
  const changeQuery = (value: string) => {
    if (openingRef.current) return
    setQuery(value)
    changeFilters({ q: value.trim() })
  }
  const navigate = (page: number) => {
    if (!result || !search || !isCurrent(search) || pending.current === search || openingRef.current) return
    const rows = search.pager.page(page)
    if (rows) {
      displayed.current = null
      setSelection(null)
      setResults({ ...result, page, rows, enter: undefined })
    } else if (search.pager.hasMore) void loadPage(search, page)
  }
  const resume = useCallback(async (row?: SessionRow) => {
    const view = displayed.current
    if (!view || !isCurrent(view.search) || pending.current === view.search || openingRef.current) return
    const { search: s, rows } = view
    if (row && !rows.includes(row)) return
    const target = row ?? rows[selectedSessionIndex(rows, view.key)]
    if (!target) return
    openingRef.current = s
    setOpening(target.key)
    setResumeError(null)
    try {
      await resumeSession(target.session, s.filters.projectId, s.scope, s.client, s.machineId)
    } catch (error) {
      if (isCurrent(s)) setResumeError({ search: s, key: target.key, text: problemSentence(error, { action: 'resume that session' }) })
    } finally {
      openingRef.current = null
      setOpening(null)
    }
  }, [isCurrent])
  const point = useCallback((row: SessionRow) => {
    const view = displayed.current
    if (!view || !isCurrent(view.search) || (view.key ?? view.rows[0]?.key) === row.key || !view.rows.includes(row)) return
    view.key = row.key
    setSelection({ search: view.search, page: view.page, key: row.key })
  }, [isCurrent])
  const move = (step: 1 | -1) => {
    const view = displayed.current
    if (!view || !isCurrent(view.search) || !view.rows.length) return
    const at = selectedSessionIndex(view.rows, view.key)
    const row = view.rows[Math.max(0, Math.min(view.rows.length - 1, at + step))]!
    point(row)
    const el = rowRefs.get(row.key)
    if (el) renderer?.scrollIntoView?.(el.id)
  }
  const listLoading = search !== null && (!result || loadingSearch === search)
  const loading = source.loading || listLoading
  const sourceError = source.error ?? (!source.loading && !client ? 'The session source is offline.' : null)
  const unavailable = !loading && !sourceError && !kindsMask
  const errors = result?.errors
  const hasMore = !!result?.search.pager.hasMore
  const hasNext = hasMore || (search?.pager.lastPage ?? 0) > pageIndex
  const small = muted(t, 1)
  const emptyTitle = sourceError || errors?.length ? 'Sessions couldn’t be loaded'
    : unavailable ? (provider === 'all' ? 'No agents available' : `${providerDisplayName(provider)} is unavailable`)
    : hasMore ? 'No matches in this batch'
    : q ? `No sessions match “${q}”` : 'No saved sessions here'
  const emptyDetail = sourceError ? sourceError
    : errors?.length ? 'Check the agent details below and refresh to retry.'
    : unavailable ? (provider === 'all' ? 'Install a supported agent, then refresh.' : 'Choose another agent or refresh.')
    : hasMore ? 'Load more sessions to keep looking.'
    : q ? 'Try another title, folder, or session ID.'
    : projectId ? 'Look in all projects or start a conversation in your agent.'
    : 'Start a conversation in an installed agent, then refresh this list.'
  const spoken = sessionsSpoken({
    query: q,
    filtered: provider !== 'all' || projectId !== scope.projectId,
    loading,
    results: visible.length,
    page: pageIndex,
    hasMore,
    errors: errors?.length ?? 0,
    emptyText: `${emptyTitle}. ${emptyDetail}`,
  })

  return (
    <Dialog onClose={close} width={672} testId="sessions-dialog">
      <DialogHeader title="Resume session" description="Pick a conversation and continue where you left off." onClose={close} />
      <div testId="sessions-announcer" role="status" aria-live="polite" aria-label={spoken} style={{ position: 'absolute', left: 0, top: 0, width: 1, height: 1, opacity: 0, pointerEvents: 'none' }} />
      <div style={{ display: 'flex', alignItems: 'center', gap: 12, paddingLeft: 20, paddingRight: 20, paddingTop: 8, paddingBottom: 12 }}>
        <Menu
          priority={7}
          open={popup === 'agent'}
          onOpenChange={(open) => setPopup((before) => open ? 'agent' : before === 'agent' ? null : before)}
          align="start"
          minWidth={208}
          testId="sessions-agent"
          rootStyle={{ flexGrow: 0 }}
          trigger={(open) => (
            <PickerChip open={open} motion="filter" icon={provider === 'all' ? 'robot-01' : undefined} mark={provider === 'all' ? undefined : provider}>
              {provider === 'all' ? 'All agents' : providerDisplayName(provider)}
            </PickerChip>
          )}
        >
          <MenuItem id="all" testId="sessions-agent-all" label="All agents" checked={provider === 'all'} disabled={!!opening} onSelect={() => changeFilters({ provider: 'all' })} />
          {SESSION_PROVIDERS.map((kind) => {
            const available = !source.loading && !sourceError && statuses.get(kind)?.available
            return (
              <MenuItem
                key={kind}
                id={kind}
                testId={`sessions-agent-${kind}`}
                iconNode={<ProviderMark kind={kind} size={14} />}
                label={providerDisplayName(kind)}
                detail={source.loading ? 'Checking…' : available ? undefined : 'Unavailable'}
                checked={provider === kind}
                disabled={!available || !!opening}
                onSelect={() => changeFilters({ provider: kind })}
              />
            )
          })}
        </Menu>
        {scope.projectId !== null && (
          <Menu
            priority={7}
            open={popup === 'project'}
            onOpenChange={(open) => setPopup((before) => open ? 'project' : before === 'project' ? null : before)}
            align="start"
            minWidth={192}
            testId="sessions-project"
            rootStyle={{ flexGrow: 0, minWidth: 0 }}
            trigger={(open) => (
              <PickerChip open={open} motion="folderPicker" icon={A.folderPicker} truncate>
                {projectId === null ? 'All projects' : projectName}
              </PickerChip>
            )}
          >
            <MenuItem id="project" testId="sessions-project-current" label={projectName} checked={projectId !== null} disabled={!!opening} onSelect={() => changeFilters({ projectId: scope.projectId })} />
            <MenuItem id="all" testId="sessions-project-all" label="All projects" checked={projectId === null} disabled={!!opening} onSelect={() => changeFilters({ projectId: null })} />
          </Menu>
        )}
        <div style={{ flexGrow: 1 }} />
        <IconButton
          testId="sessions-refresh"
          icon={A.refreshSessions}
          motion="refreshSessions"
          label="Refresh sessions"
          disabled={source.loading || !!opening}
          onClick={() => {
            if (source.loading || openingRef.current) return
            currentSearch.current = null
            setRevision((n) => n + 1)
            source.reload()
          }}
        />
      </div>
      <div style={{ paddingLeft: 20, paddingRight: 20, paddingBottom: 4 }}>
        <Label color={small} size={13}>
          Search sessions
        </Label>
      </div>
      <div style={{ display: 'flex', paddingLeft: 20, paddingRight: 20 }}>
        <SearchField
          size="lg"
          label="Search sessions"
          autoFocus
          width="100%"
          value={query}
          testId="sessions-input"
          placeholder="Title, folder, or session ID"
          onChange={changeQuery}
          onSubmit={() => { if (popup === null) void resume() }}
          onKeyDown={(e) => {
            if (popup !== null) return
            if (e.key === 'escape') close()
            else if (e.key === 'down') move(1)
            else if (e.key === 'up') move(-1)
          }}
        />
      </div>
      <div ref={listRef} testId="sessions-list" style={{ display: 'flex', flexDirection: 'column', maxHeight: 368, overflowY: 'scroll', paddingLeft: 12, paddingRight: 12, paddingTop: 4, paddingBottom: 4 }}>
        {visible.map((row, at) => (
          <PickerRow
            key={row.key}
            row={row}
            at={at}
            active={at === active}
            collision={collisionLabels.get(row.key)}
            opening={opening}
            enter={result?.enter && at >= result.enter.from ? result.enter.kind : undefined}
            refs={rowRefs}
            onPoint={point}
            onResume={resume}
          />
        ))}
        {(loading || visible.length === 0) && (
          <div style={{ display: 'flex', flexDirection: 'column', alignItems: 'center', justifyContent: 'center', gap: 8, minHeight: visible.length ? 0 : 144, paddingTop: 8, paddingBottom: 8 }}>
            {loading ? (
              <Working size={14} color={small} label={source.loading ? 'Checking agents' : q ? 'Searching sessions' : 'Finding saved sessions'} />
            ) : (
              <>
                <Label color={t.text} weight={500}>{emptyTitle}</Label>
                <Label color={small}>{emptyDetail}</Label>
                {!sourceError && !errors?.length && !unavailable && !hasMore && (q || projectId) && (
                  <Button size="sm" onClick={() => (q ? changeQuery('') : changeFilters({ projectId: null }))}>{q ? 'Clear search' : 'Show all projects'}</Button>
                )}
              </>
            )}
          </div>
        )}
        {(pageIndex > 0 || hasNext) && (
          <div style={{ display: 'flex', justifyContent: 'center', gap: 12, paddingTop: 8, paddingBottom: 8 }}>
            {pageIndex > 0 && <Button variant="ghost" size="sm" disabled={listLoading || !!opening} onClick={() => navigate(pageIndex - 1)}>Previous sessions</Button>}
            {hasNext && (
              <Button variant="ghost" size="sm" disabled={listLoading || !!opening} onClick={() => navigate(pageIndex + 1)}>
                {visible.length === SESSION_PAGE_SIZE ? 'Next sessions' : 'Load more sessions'}
              </Button>
            )}
          </div>
        )}
      </div>
      {!!errors?.length && (
        <div style={{ display: 'flex', flexDirection: 'column', gap: 6, paddingLeft: 20, paddingRight: 20, paddingTop: 8, paddingBottom: 8 }}>
          {errors.map(({ kind, error }) => (
            <Label key={kind} color={small} size={13}>
              {`${providerDisplayName(kind)}: ${error}`}
            </Label>
          ))}
        </div>
      )}
      <div style={{ display: 'flex', flexDirection: 'column', gap: 12, borderTopWidth: 1, borderColor: t.border, paddingLeft: 20, paddingRight: 20, paddingTop: 16, paddingBottom: 16 }}>
        {resumeError && resumeError.search === search && resumeError.key === selected?.key && (
          <Label color={t.red} size={14}>
            {resumeError.text}
          </Label>
        )}
        <div style={{ display: 'flex', alignItems: 'center', justifyContent: 'space-between', gap: 16 }}>
          {opening ? (
            <Working color={small} label="Opening the saved conversation" />
          ) : (
            <div style={{ display: 'flex', alignItems: 'center', gap: 4 }}>
              <Kbd keys={['↑']} />
              <Kbd keys={['↓']} />
              <Label color={small} size={13}>
                to browse ·
              </Label>
              <Kbd keys={['↵']} />
              <Label color={small} size={13}>
                to resume
              </Label>
            </div>
          )}
          <Button
            testId="sessions-resume"
            variant="primary"
            size="lg"
            busy={!!opening}
            disabled={!client || !selected || loading}
            onClick={() => { if (popup === null) void resume() }}
          >
            {opening ? 'Opening…' : selected?.session.thread_id ? 'Open thread' : 'Resume session'}
          </Button>
        </div>
      </div>
    </Dialog>
  )
}

const PickerRow = memo(function PickerRow({ row, at, active, collision, opening, enter, refs, onPoint, onResume }: {
  row: SessionRow
  at: number
  active: boolean
  collision?: SessionCollisionLabel
  opening: string | null
  enter?: 'row' | 'pane'
  refs: Map<string, PublicInstance>
  onPoint: (row: SessionRow) => void
  onResume: (row: SessionRow) => Promise<void>
}) {
  const t = useTheme()
  const small = muted(t, 1)
  const { session, key, folder } = row
  const element = (
    <div
      ref={(el) => {
        if (el) refs.set(key, el)
        else refs.delete(key)
      }}
      testId={`session-${at}`}
      aria-label={collision?.label}
      onMouseMove={() => onPoint(row)}
      onClick={() => void onResume(row)}
      style={{
        display: 'flex',
        alignItems: 'flex-start',
        gap: 12,
        paddingLeft: 12,
        paddingRight: 12,
        paddingTop: 10,
        paddingBottom: 10,
        borderRadius: 14,
        cursor: opening ? 'default' : 'pointer',
        opacity: opening && opening !== key ? 0.64 : 1,
        ...(active ? { backgroundColor: t.buttonSecondaryHover } : {}),
      }}
    >
      <div style={{ display: 'flex', width: 24, height: 24, alignItems: 'center', justifyContent: 'center', flexShrink: 0 }}>
        <ProviderMark kind={session.provider} size={17} />
      </div>
      <div style={{ display: 'flex', flexDirection: 'column', gap: 4, flexGrow: 1, minWidth: 0 }}>
        <Label color={t.text} weight={500} truncate>
          {session.title || 'Untitled session'}
        </Label>
        <div style={{ display: 'flex', alignItems: 'baseline', gap: 8, minWidth: 0 }}>
          {collision?.agent && (
            <Label color={small} size={13} weight={500} truncate style={{ flexShrink: 0 }}>
              {collision.agent}
            </Label>
          )}
          <Label color={small} size={13} weight={500} truncate style={{ flexShrink: 0, maxWidth: 220 }}>
            {folder}
          </Label>
          <Label color={muted(t, 0.7)} size={13} truncate>
            {session.cwd}
          </Label>
        </div>
      </div>
      <div style={{ display: 'flex', flexDirection: 'column', alignItems: 'flex-end', gap: 4, flexShrink: 0, paddingTop: 2 }}>
        <Label color={small} size={13}>
          {relativeTime(session.updated_at)}
        </Label>
        {session.thread_id && (
          <Label color={small} size={13}>
            In Koko
          </Label>
        )}
      </div>
    </div>
  )
  return enter ? <Rise kind={enter}>{element}</Rise> : element
})
