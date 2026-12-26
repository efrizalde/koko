// Commit history graph inside the Changes tab's Commit source (#216).
// This replaces the old short "Choose commit" menu: the row itself is
// the one select control, and picking a commit drives the existing diff
// surface below, so there is no second picker or Open button to keep in
// step. Pages append as the reader scrolls; search runs in the daemon
// over the unfiltered walk, so matches keep their branch lanes.
import { Working } from '../kit/Working.tsx'
import { memo, useCallback, useEffect, useMemo, useRef, useState } from 'react'
import { useGpuix, type PublicInstance } from '@gpuix/react'
import type { GitLogEntry } from '../../../../packages/koko-client/src/types.ts'
import { errorMessage } from '../../../../packages/koko-client/src/problem.ts'
import { threadClientOrNull } from '../state.ts'
import { Label, useTheme } from '../ui.tsx'
import { Button } from '../kit/Button.tsx'
import { SearchField } from '../kit/SearchField.tsx'
import { Segmented } from '../kit/Segmented.tsx'
import { PR_SCROLL_LAYOUT } from '../pulls/scroll-layout.ts'
import { commitBody, commitDetail, commitMeta, graphSvg, graphWidth, historySpoken, HISTORY_PAGE, HISTORY_ROW_HEIGHT } from './commitHistory.ts'

type Scope = 'current' | 'all'

export function CommitHistory({ threadId, rootId, selected, onSelect, refreshKey, height }: {
  threadId: string
  /** One of the chat's additional Git folders (#997); absent reads the main checkout. */
  rootId?: string | null
  selected: string
  onSelect: (commit: GitLogEntry) => void
  /** Bumped by the diff pane when the workspace changes under the history. */
  refreshKey: number
  height: number
}) {
  const t = useTheme()
  const { renderer } = useGpuix()
  const [scope, setScope] = useState<Scope>('current')
  const [query, setQuery] = useState('')
  const [debounced, setDebounced] = useState('')
  const [commits, setCommits] = useState<GitLogEntry[]>([])
  const [hasMore, setHasMore] = useState(false)
  const [loading, setLoading] = useState(true)
  // Which walk the loaded commits belong to, as a thread, root, scope,
  // and query key. The spoken count waits until it matches the walk on
  // screen, so the debounce handoff render, where the new query has
  // landed but the fresh walk has not started, cannot speak the
  // previous count under the new query.
  const [settledWalk, setSettledWalk] = useState<string | null>(null)
  const [error, setError] = useState<unknown>(null)
  const listRef = useRef<PublicInstance | null>(null)
  const request = useRef(0)
  const state = useRef({ commits, hasMore, loading, scope, debounced, selected })
  state.current = { commits, hasMore, loading, scope, debounced, selected }
  const anchor = useRef(0)
  const anchorBeforeSearch = useRef<{ index: number; hash?: string } | null>(null)
  const signature = useRef('')
  const width = useMemo(() => graphWidth(commits), [commits])
  const selectedCommit = commits.find((commit) => commit.hash === selected)

  const scrollTo = useCallback((index: number) => {
    if (index > 0 && listRef.current) renderer?.scrollToItem?.(listRef.current.id, index)
  }, [renderer])

  const load = useCallback(async (offset: number, limit: number, append: boolean) => {
    const client = threadClientOrNull(threadId)
    if (!client) return
    const mine = ++request.current
    const walk = JSON.stringify([threadId, rootId ?? '', state.current.scope, state.current.debounced])
    setLoading(true)
    try {
      const result = await client.call('git.log', {
        thread_id: threadId,
        ...(rootId ? { root_id: rootId } : {}),
        limit,
        offset,
        all_branches: state.current.scope === 'all',
        ...(state.current.debounced ? { query: state.current.debounced } : {}),
      })
      if (request.current !== mine) return
      setError(null)
      setHasMore(!!result.has_more)
      setCommits((previous) => {
        if (!append) return result.commits
        const seen = new Set(previous.map((commit) => commit.hash))
        return [...previous, ...result.commits.filter((commit) => !seen.has(commit.hash))]
      })
      setSettledWalk(walk)
      if (!append && offset === 0) {
        if (!state.current.debounced && result.commits[0]) {
          const first = result.commits[0]
          signature.current = `${first.hash}:${(first.refs ?? []).join(',')}:${first.is_head ? 'head' : ''}`
        }
        // First open starts on the newest commit; a refresh whose
        // selected commit was rewritten away lands there too, rather
        // than leaving the diff pointing at a hash that is gone.
        const current = state.current
        const wasLoaded = current.commits.some((commit) => commit.hash === current.selected)
        if (result.commits[0] && (!current.selected || (wasLoaded && !result.commits.some((commit) => commit.hash === current.selected)))) {
          onSelect(result.commits[0])
        }
      }
    } catch (e) {
      if (request.current === mine) setError(e ?? new Error('Unknown failure'))
    } finally {
      if (request.current === mine) setLoading(false)
    }
  }, [threadId, rootId, onSelect])

  // Scope and search restart the walk from the newest match. Clearing a
  // search restores the reader's place in the full graph.
  const firstLoad = useRef(true)
  useEffect(() => {
    const timer = setTimeout(() => setDebounced(query.trim()), 250)
    return () => clearTimeout(timer)
  }, [query])
  useEffect(() => {
    if (debounced && !anchorBeforeSearch.current) {
      anchorBeforeSearch.current = { index: anchor.current, hash: state.current.commits[anchor.current]?.hash }
    }
    const restore = !debounced ? anchorBeforeSearch.current : null
    if (!debounced) anchorBeforeSearch.current = null
    void load(0, HISTORY_PAGE, false).then(() => {
      if (!restore) return
      const index = restore.hash ? state.current.commits.findIndex((commit) => commit.hash === restore.hash) : -1
      scrollTo(index >= 0 ? index : restore.index)
    })
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [scope, debounced, threadId, rootId])

  // The workspace changed (a turn landed, a commit was made here):
  // reload as much as the reader had loaded and keep their place.
  useEffect(() => {
    if (firstLoad.current) { firstLoad.current = false; return }
    const keep = Math.min(Math.max(state.current.commits.length, HISTORY_PAGE), 1000)
    const at = anchor.current
    const hash = state.current.commits[at]?.hash
    void load(0, keep, false).then(() => {
      const index = hash ? state.current.commits.findIndex((commit) => commit.hash === hash) : -1
      scrollTo(index >= 0 ? index : at)
    })
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [refreshKey])

  // A commit made outside Koko (a terminal, another worktree) refreshes
  // the graph too: one cheap probe while the history is open, and a
  // reload in place only when the tip actually moved.
  useEffect(() => {
    const timer = setInterval(() => {
      const client = threadClientOrNull(threadId)
      if (!client || state.current.loading) return
      void client.call('git.log', { thread_id: threadId, ...(rootId ? { root_id: rootId } : {}), limit: 1, all_branches: state.current.scope === 'all' }).then((result) => {
        const first = result.commits[0]
        const next = first ? `${first.hash}:${(first.refs ?? []).join(',')}:${first.is_head ? 'head' : ''}` : ''
        if (!next || next === signature.current) return
        signature.current = next
        const keep = Math.min(Math.max(state.current.commits.length, HISTORY_PAGE), 1000)
        const at = anchor.current
        const hash = state.current.commits[at]?.hash
        void load(0, keep, false).then(() => {
          const index = hash ? state.current.commits.findIndex((commit) => commit.hash === hash) : -1
          scrollTo(index >= 0 ? index : at)
        })
      }, () => { /* the next probe retries */ })
    }, 5000)
    return () => clearInterval(timer)
  }, [threadId, rootId, load, scrollTo])

  const onVisibleRange = useCallback((event: { startIndex?: number; endIndex?: number }) => {
    if (event.startIndex != null) anchor.current = event.startIndex
    const current = state.current
    if (event.endIndex != null && event.endIndex >= current.commits.length - 5 && current.hasMore && !current.loading) {
      void load(current.commits.length, HISTORY_PAGE, true)
    }
  }, [load])

  const move = useCallback((from: number, delta: number) => {
    const next = state.current.commits[from + delta]
    if (next) { onSelect(next); scrollTo(from + delta) }
  }, [onSelect, scrollTo])

  // One shared empty line, so the spoken form cannot drift from the visible one.
  const emptyText = debounced ? `No commits match “${debounced}”.` : 'No commits yet.'
  const walk = JSON.stringify([threadId, rootId ?? '', scope, debounced])
  const spoken = historySpoken({ query, debounced, allBranches: scope === 'all', count: commits.length, hasMore, pending: settledWalk !== walk, failed: error != null, emptyText })

  return <div testId="commit-history" style={{ position: 'relative', display: 'flex', flexDirection: 'column', gap: 4, flexShrink: 0 }}>
    <div testId="history-announcer" role="status" aria-live="polite" aria-label={spoken} style={{ position: 'absolute', left: 0, top: 0, width: 1, height: 1, opacity: 0, pointerEvents: 'none' }} />
    <div style={{ display: 'flex', alignItems: 'center', gap: 6 }}>
      <div style={{ flexGrow: 1, minWidth: 0 }}>
        <SearchField label="Search history" testId="history-search" value={query} onChange={setQuery} placeholder="Message, author, or hash" size="sm" width="100%" />
      </div>
      <Segmented testId="history-scope" aria-label="History scope" size="sm" segmentPadX={7} value={scope} onChange={(value) => setScope(value as Scope)} options={[
        { value: 'current', label: 'Current' },
        { value: 'all', label: 'All' },
      ]} />
    </div>
    {error != null
      ? <div style={{ display: 'flex', alignItems: 'center', gap: 6, height, justifyContent: 'center' }}>
          <div role="alert"><Label color={t.textSecondary} size={12}>{errorMessage(error)}</Label></div>
          <Button size="sm" variant="ghost" testId="history-retry" onClick={() => void load(0, HISTORY_PAGE, false)}>Retry</Button>
        </div>
      : commits.length === 0
        ? <div style={{ display: 'flex', alignItems: 'center', justifyContent: 'center', height }}>
            {loading ? <Working size={12} label="Loading history" /> : <Label color={t.textSecondary} size={12} style={{ opacity: 0.7 }}>{emptyText}</Label>}
          </div>
        : <virtual-list {...PR_SCROLL_LAYOUT} overdraw={0} ref={listRef} testId="history-list" estimatedItemHeight={HISTORY_ROW_HEIGHT} onVisibleRange={onVisibleRange} style={{ height, width: '100%' }}>
            {commits.map((commit, index) => <HistoryRow key={commit.hash} commit={commit} index={index} width={width} selected={commit.hash === selected} onSelect={onSelect} onMove={move} />)}
            {hasMore && <div testId="history-more" style={{ display: 'flex', alignItems: 'center', justifyContent: 'center', height: 28 }}>
              {loading ? <Working size={11} label="Loading older commits" /> : <Label color={t.textTertiary} size={11}>Scroll for older commits</Label>}
            </div>}
          </virtual-list>}
    {selectedCommit && <div testId="history-detail" style={{ display: 'flex', flexDirection: 'column', gap: 1, paddingLeft: 8, paddingRight: 8 }}>
      {commitBody(selectedCommit) && <Label color={t.textSecondary} size={11} truncate>{commitBody(selectedCommit).split('\n')[0]}</Label>}
      <Label color={t.textTertiary} size={11} truncate>{commitDetail(selectedCommit)}</Label>
    </div>}
  </div>
}

const HistoryRow = memo(function HistoryRow({ commit, index, width, selected, onSelect, onMove }: {
  commit: GitLogEntry
  index: number
  width: number
  selected: boolean
  onSelect: (commit: GitLogEntry) => void
  onMove: (from: number, delta: number) => void
}) {
  const t = useTheme()
  const refs = commit.refs ?? []
  return <div testId={`history-commit-${commit.hash}`} role="button" tabIndex={0} aria-label={`${commit.subject}, ${commit.author}, ${commit.hash.slice(0, 7)}${commit.is_head ? ', HEAD' : ''}`}
    onClick={() => onSelect(commit)}
    onKeyDown={(event) => {
      if (event.key === 'enter' || event.key === 'space') onSelect(commit)
      else if (event.key === 'down') onMove(index, 1)
      else if (event.key === 'up') onMove(index, -1)
    }}
    style={{ display: 'flex', alignItems: 'center', gap: 6, height: HISTORY_ROW_HEIGHT, paddingLeft: 4, paddingRight: 8, borderRadius: 6, cursor: 'pointer', backgroundColor: selected ? t.selected : undefined, hover: { backgroundColor: selected ? t.selected : t.buttonSecondaryHover } }}>
    {width > 0 && <svg source={graphSvg(commit, width)} style={{ width, height: HISTORY_ROW_HEIGHT, flexShrink: 0, color: selected ? t.link : t.textTertiary, pointerEvents: 'none' }} />}
    <div style={{ display: 'flex', flexDirection: 'column', flexGrow: 1, minWidth: 0, gap: 1 }}>
      <div style={{ display: 'flex', alignItems: 'center', gap: 5, minWidth: 0 }}>
        <Label color={t.text} size={13} weight={selected ? 500 : 400} truncate style={{ flexShrink: 1 }}>{commit.subject || '(no message)'}</Label>
        {commit.is_head && <Label color={t.link} size={10} weight={600} style={{ borderRadius: 20, paddingLeft: 6, paddingRight: 6, backgroundColor: t.selected, flexShrink: 0 }}>HEAD</Label>}
        {refs.slice(0, 2).map((ref) => <Label key={ref} color={t.textSecondary} size={10} truncate style={{ borderRadius: 20, paddingLeft: 6, paddingRight: 6, backgroundColor: t.v('--color-background-elevated-secondary'), flexShrink: 1 }}>{ref}</Label>)}
        {refs.length > 2 && <Label color={t.textTertiary} size={10} style={{ flexShrink: 0 }}>{`+${refs.length - 2}`}</Label>}
      </div>
      <Label color={t.textTertiary} size={11} truncate>{commitMeta(commit)}</Label>
    </div>
  </div>
})
