import { Working } from '../kit/Working.tsx'
import { sideOwner } from '../dock/sideNavigation.ts'
// A project's archived threads, opened from the last row of its sidebar list, with search: titles and settled message
// text (`threads.search`, bounded pages), project/date/has-changes filters, and a line saying why each hit matched.
// Archiving keeps everything: a thread opens here read-only (its page offers Unarchive in place of the composer), and
// opening one never un-archives it. ↑/↓ browse, Enter opens.
import { useGpuix, type PublicInstance } from '@gpuix/react'
import { useEffect, useRef, useState } from 'react'
import { relativeTime } from '@/lib/format'
import { describe } from '../problems/describe.ts'
import { problemProps } from '../problems/props.ts'
import { ProblemState } from '../kit/Problem.tsx'
import { isChildThread, isInboundThread } from '../../../../packages/koko-client/src/subagents.ts'
import type { Thread, ThreadSearchHit } from '../../../../packages/koko-client/src/types.ts'
import { Button } from '../kit/Button.tsx'
import { SearchField } from '../kit/SearchField.tsx'
import { Segmented } from '../kit/Segmented.tsx'
import { Switch } from '../kit/Switch.tsx'
import { toastProblem } from '../problems/toast.ts'
import { requireProjectClient, useApp } from '../state.ts'
import { Label, ProviderMark, useTheme } from '../ui.tsx'
import { useThreadPalAvatar } from '../pals/threadAvatar.tsx'
import { unarchiveThread } from './actions.ts'
import { ARCHIVE_DATE_RANGES, EMPTY_ARCHIVE_FILTERS, archiveSearchParams, archivedBatchCount, filtersActive, foldArchivedHits, matchReason, withoutRestoredHits, type ArchiveDateRange, type ArchiveFilters } from './archiveSearch.ts'
import { archivedSpoken } from './archivedSpoken.ts'
import { openThread } from './history.ts'
import { searchJumpTarget } from '../find/model.ts'
import { Dialog, DialogHeader, muted } from './overlay.tsx'
import { setNav, useNav } from './store.ts'

export function ArchivedDialog() {
  const archived = useNav((s) => s.archived)
  if (!archived) return null
  return <ArchivedList key={archived.projectId} projectId={archived.projectId} />
}

type Load =
  | { state: 'loading' }
  | { state: 'ready'; hits: ThreadSearchHit[]; nextCursor: string | null; searching: boolean }
  | { state: 'failed'; error: unknown }

function ArchivedList({ projectId }: { projectId: string }) {
  const t = useTheme()
  const palAvatar = useThreadPalAvatar()
  const { renderer } = useGpuix()
  const project = useApp((s) => s.projects.find((p) => p.id === projectId))
  const projects = useApp((s) => s.projects)
  const [filters, setFilters] = useState<ArchiveFilters>(EMPTY_ARCHIVE_FILTERS)
  const [load, setLoad] = useState<Load>({ state: 'loading' })
  const [attempt, setAttempt] = useState(0)
  const [highlight, setHighlight] = useState(0)
  const [busy, setBusy] = useState<string | null>(null)
  const rowRefs = useRef(new Map<number, PublicInstance>())
  const close = () => setNav({ archived: null })
  const filtersKey = JSON.stringify(filters)

  // One bounded search per filter state (debounced while typing); earlier results stay up while the next page loads.
  useEffect(() => {
    let live = true
    // Mark searching at the filter change, not after the typing debounce,
    // so the count line and its spoken form never name the previous
    // filter's results as the new filter's.
    setLoad((current) => (current.state === 'ready' ? { ...current, searching: true } : current))
    const timer = setTimeout(() => {
      setLoad((current) => (current.state === 'ready' ? { ...current, searching: true } : { state: 'loading' }))
      let client
      try { client = requireProjectClient(projectId) } catch (error) { setLoad({ state: 'failed', error }); return }
      client
        .call('threads.search', archiveSearchParams(filters, projectId, new Date()))
        .then((result) => {
          if (!live) return
          const hits = result.threads.filter((hit) => hit.thread.status === 'archived' && (!isChildThread(hit.thread) || !!hit.thread.archived_with) && !isInboundThread(hit.thread))
          setLoad({ state: 'ready', hits, nextCursor: result.next_cursor ?? null, searching: false })
          setHighlight(0)
        })
        .catch((error: unknown) => live && setLoad({ state: 'failed', error }))
    }, filters.query ? 120 : 0)
    return () => { live = false; clearTimeout(timer) }
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [projectId, filtersKey, attempt])

  const hits = load.state === 'ready' ? load.hits : []
  const rows = foldArchivedHits(hits)
  const threads = rows.map((row) => row.hit.thread)
  const active = Math.min(highlight, Math.max(0, threads.length - 1))
  const open = (hit: ThreadSearchHit | undefined) => {
    if (!hit) return
    close()
    // A message hit opens at the matched message; a title hit opens plainly.
    openThread(hit.thread.id, undefined, searchJumpTarget(hit, filters.query), sideOwner(hit.thread))
  }
  const loadMore = () => {
    if (load.state !== 'ready' || !load.nextCursor || load.searching) return
    setLoad({ ...load, searching: true })
    let client
    try { client = requireProjectClient(projectId) } catch (error) { setLoad({ state: 'failed', error }); return }
    client
      .call('threads.search', archiveSearchParams(filters, projectId, new Date(), load.nextCursor))
      .then((result) => {
        const more = result.threads.filter((hit) => hit.thread.status === 'archived' && (!isChildThread(hit.thread) || !!hit.thread.archived_with) && !isInboundThread(hit.thread))
        setLoad((current) => current.state === 'ready' ? { state: 'ready', hits: [...current.hits, ...more], nextCursor: result.next_cursor ?? null, searching: false } : current)
      })
      .catch((error: unknown) => setLoad({ state: 'failed', error }))
  }
  const unarchive = async (thread: Thread, foldedChildren: number) => {
    if (busy) return
    setBusy(thread.id)
    try {
      // The folded children come back with it, so the Archived count drops
      // by the whole row, not only the parent (#457).
      await unarchiveThread(thread.id, undefined, undefined, archivedBatchCount(thread, foldedChildren))
      // Children archived with it came back too, so their hits leave with it.
      setLoad((current) => (current.state === 'ready' ? { ...current, hits: withoutRestoredHits(current.hits, thread.id) } : current))
    } catch (error) {
      toastProblem(error, { action: 'bring the thread back', projectId })
    } finally {
      setBusy(null)
    }
  }
  const latest = useRef(active)
  latest.current = active
  const move = (step: 1 | -1) => {
    if (!threads.length) return
    const next = Math.max(0, Math.min(threads.length - 1, latest.current + step))
    latest.current = next
    setHighlight(next)
    const el = rowRefs.current.get(next)
    if (el) renderer?.scrollIntoView?.(el.id)
  }
  const projectName = (id: string) => projects.find((p) => p.id === id)?.name ?? ''
  const narrowed = filtersActive(filters)
  const emptyText = narrowed ? 'No archived threads match these filters' : 'No archived threads'
  const spoken = archivedSpoken({
    narrowed,
    searching: load.state === 'ready' && load.searching,
    failed: load.state === 'failed',
    results: load.state === 'ready' ? hits.length : null,
    moreAvailable: load.state === 'ready' && !!load.nextCursor,
    emptyText,
  })

  return (
    <Dialog onClose={close} width={560} testId="archived-dialog">
      <div testId="archived-announcer" role="status" aria-live="polite" aria-label={spoken} style={{ position: 'absolute', left: 0, top: 0, width: 1, height: 1, opacity: 0, pointerEvents: 'none' }} />
      <DialogHeader title="Archived" description={project?.name} onClose={close} />
      <div style={{ display: 'flex', flexDirection: 'column', gap: 8, paddingLeft: 12, paddingRight: 12, paddingTop: 4 }}>
        <SearchField testId="archived-search" label="Search archived threads" autoFocus value={filters.query} onChange={(query) => setFilters((f) => ({ ...f, query }))} placeholder="Search titles and messages" />
        <div style={{ display: 'flex', alignItems: 'center', gap: 10, flexWrap: 'wrap' }}>
          <Segmented testId="archived-scope" aria-label="Archive search scope" options={[{ value: 'project', label: 'This project' }, { value: 'all', label: 'All projects' }]} value={filters.allProjects ? 'all' : 'project'} onChange={(value) => setFilters((f) => ({ ...f, allProjects: value === 'all' }))} />
          <Segmented testId="archived-date" aria-label="Archive search date range" options={ARCHIVE_DATE_RANGES} value={filters.dateRange} onChange={(value) => setFilters((f) => ({ ...f, dateRange: value as ArchiveDateRange }))} />
          <div style={{ display: 'flex', alignItems: 'center', gap: 6 }}>
            <Switch testId="archived-has-changes" aria-label="Only threads that changed files" checked={filters.hasChanges} onCheckedChange={(checked) => setFilters((f) => ({ ...f, hasChanges: checked }))} />
            <Label color={t.textSecondary} size={12}>Changed files</Label>
          </div>
        </div>
        {load.state === 'ready' && (
          <Label color={muted(t, 0.79)} size={12}>
            {load.searching ? 'Searching…' : `${hits.length} ${hits.length === 1 ? 'result' : 'results'}${load.nextCursor ? ' · more available' : ''}`}
          </Label>
        )}
      </div>
      <div
        testId="archived-list"
        tabIndex={0}
        onKeyDown={(e) => {
          const key = e.key ?? ''
          if (key === 'escape') close()
          else if (key === 'down') move(1)
          else if (key === 'up') move(-1)
          else if (key === 'enter') open(rows[latest.current]?.hit)
        }}
        style={{ display: 'flex', flexDirection: 'column', maxHeight: 420, overflowY: 'scroll', paddingLeft: 8, paddingRight: 8, paddingTop: 4, paddingBottom: 12 }}
      >
        {rows.map((row, at) => {
          const hit = row.hit
          const thread = hit.thread
          const reason = matchReason(hit, filters.query)
          return (
            // The row opens the thread; Unarchive sits beside it (a sibling, so its press does not open the thread too).
            <div
              key={thread.id}
              ref={(el) => {
                if (el) rowRefs.current.set(at, el)
                else rowRefs.current.delete(at)
              }}
              onMouseMove={() => {
                if (active !== at) setHighlight(at)
              }}
              style={{ position: 'relative', borderRadius: 10, ...(at === active ? { backgroundColor: t.buttonSecondaryHover } : {}) }}
            >
              <div
                testId={`archived-thread-${thread.id}`}
                onClick={() => open(hit)}
                style={{ display: 'flex', alignItems: 'center', gap: 12, minHeight: 40, paddingTop: 4, paddingBottom: 4, paddingLeft: 12, paddingRight: 112, cursor: 'pointer' }}
              >
                <div style={{ display: 'flex', width: 16, height: 16, alignItems: 'center', justifyContent: 'center', flexShrink: 0 }}>
                  {palAvatar(thread.id) ?? <ProviderMark kind={thread.provider.kind} size={14} />}
                </div>
                <div style={{ display: 'flex', flexDirection: 'column', flexGrow: 1, minWidth: 0 }}>
                  <Label color={t.text} truncate>
                    {thread.title || 'Untitled'}
                  </Label>
                  {reason === 'message' && hit.snippet && (
                    <Label color={muted(t, 0.79)} size={12} truncate>{hit.snippet}</Label>
                  )}
                  {reason === 'title' && (
                    <Label color={muted(t, 0.79)} size={12}>Title match</Label>
                  )}
                  {row.childTitles.length > 0 && (
                    <Label color={muted(t, 0.79)} size={12} truncate>
                      {`with ${row.childTitles.length} child thread${row.childTitles.length === 1 ? '' : 's'}: ${row.childTitles.join(', ')}`}
                    </Label>
                  )}
                </div>
                {filters.allProjects && (
                  <Label color={muted(t, 0.79)} size={12} truncate style={{ flexShrink: 0, maxWidth: 120 }}>{projectName(thread.project_id)}</Label>
                )}
              </div>
              <div style={{ position: 'absolute', top: 0, bottom: 0, right: 8, display: 'flex', alignItems: 'center' }}>
                {at === active ? (
                  <Button variant="secondary" size="sm" testId={`unarchive-${thread.id}`} busy={busy === thread.id} onClick={() => void unarchive(thread, row.childTitles.length)}>
                    Unarchive
                  </Button>
                ) : (
                  <Label color={muted(t, 0.79)} size={12}>
                    {relativeTime(thread.updated_at)}
                  </Label>
                )}
              </div>
            </div>
          )
        })}
        {load.state === 'loading' && (
          <div style={{ display: 'flex', alignItems: 'center', justifyContent: 'center', gap: 8, minHeight: 96 }}>
            <Working label="Loading archived threads" />
          </div>
        )}
        {load.state === 'ready' && hits.length === 0 && (
          <div style={{ display: 'flex', alignItems: 'center', justifyContent: 'center', minHeight: 96 }}>
            <Label color={muted(t, 0.79)}>{emptyText}</Label>
          </div>
        )}
        {load.state === 'ready' && load.nextCursor && (
          <div style={{ display: 'flex', justifyContent: 'center', paddingTop: 8 }}>
            <Button variant="secondary" size="sm" testId="archived-more" busy={load.searching} onClick={loadMore}>Load more</Button>
          </div>
        )}
        {load.state === 'failed' && (
          <ProblemState {...problemProps(describe(load.error, { action: 'search the archived threads' }), { retry: () => setAttempt((n) => n + 1), projectId }, 'archived-problem')} />
        )}
      </div>
    </Dialog>
  )
}
