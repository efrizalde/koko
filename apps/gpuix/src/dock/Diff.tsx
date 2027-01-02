import { DOCK_ICONS } from './icons.ts'
import { memo, useCallback, useEffect, useMemo, useRef, useState, useSyncExternalStore, type ReactNode } from 'react'
import { useGpuix, type PublicInstance } from '@gpuix/react'
import { PROJECT_ROOTS_GIT_HISTORY_FEATURE, type BranchInfo, type Checkpoint, type Diff as ThreadDiff, type DiffSource, type FileChange, type GitFileStatus, type GitLogEntry, type GitStatus, type Thread } from '../../../../packages/koko-client/src/types.ts'
import { Menu, MenuCheckboxItem, MenuItem, MenuLabel, MenuSeparator, Tip } from '../nav/overlay.tsx'
import { Segmented } from '../kit/Segmented.tsx'
import { SearchField } from '../kit/SearchField.tsx'
import { branchSpoken } from '../kit/branchSpoken.ts'
import { IconButton } from '../kit/IconButton.tsx'
import { findInPatch, findInVisiblePatches, hideWhitespaceOnly, hunkPatch, lineRangePatch, patchCopyVerdict, whitespaceHiddenLabel } from './diffPatch.ts'
import { effectiveDiffLayout, setDiffSettings, useDiffSettings, type DiffLayout } from './diffSettings.ts'
import { updateThread } from '../nav/actions.ts'
import { PR_SCROLL_LAYOUT } from '../pulls/scroll-layout.ts'
import { autoFollowPull } from '../pulls/follow.ts'
import { filterFiles } from '../pulls/changes/model.ts'
import { diffFilesSpoken } from './diffFilesSpoken.ts'
import { diffRepoEmptyLabel, diffRepoOptions } from './diffRepoFilter.ts'
import { SplitDiff } from './SplitDiff.tsx'
import { Icon } from '../icons.tsx'
import { ISLAND } from '../MatrixLoader.tsx'
import { errorMessage } from '../../../../packages/koko-client/src/problem.ts'
import { gitStatusRefreshes } from '../../../../packages/koko-client/src/gitStatusRefresh.ts'
import { ProblemRow } from '../kit/Problem.tsx'
import { describe } from '../problems/describe.ts'
import { problemProps } from '../problems/props.ts'
import { toastProblem } from '../problems/toast.ts'
import { N } from '../nav/glyphs.ts'
import { callThread, machineOfThreadId, onOpenEvent, threadClientOrNull, useApp, useThreadLive, type StateThread } from '../state.ts'
import { activeEnvironment } from '../shell/environment.ts'
import { gitStatusMissKey, gitStatusMisses } from '../../../../packages/koko-client/src/negativeCache.ts'
import { observeElementBounds } from '../native/layout.ts'
import { UnifiedDiff } from './UnifiedDiff.tsx'
import { BinaryDiff } from './BinaryDiff.tsx'
import { MarkdownDiff } from './MarkdownDiff.tsx'
import { previewKind } from './previewFiles.ts'
import { diffRangeFor } from './binaryDiffInfo.ts'
import { NativeDiffHeader } from '../native/DiffView.tsx'
import { Label, useTheme } from '../ui.tsx'
import { Button } from '../kit/Button.tsx'
import { useControls } from '../kit/controls.ts'
import { focusVisibleOutline } from '../kit/focusOutline.ts'
import { openDockFile } from './store.ts'
import { diffFileIcons } from '../native/diff-file-icons.ts'
import { fileIconColors } from '../native/file-icon-colors.ts'
import { getFileIconName } from '../shared/lib/kit/fileIcons.ts'
import { LoadingLines } from './loading.tsx'
import { Spinner } from '../kit/Spinner.tsx'
import { changedReposLabel, commitDetail, includedMembers, isGroupThread, repoBadge } from '../../../../packages/koko-client/src/groups.ts'
import { diffFileOpen, isGeneratedFile, orderFilesGeneratedLast, setAllDiffFilesOpen, toggleDiffFileOpen } from '../../../../packages/koko-client/src/generatedFiles.ts'
import { discardedTurnIds, type Block } from '../../../../packages/koko-client/src/transcript.ts'
import { fileParts, groupDiffRows, GroupEnvironmentRows, groupDirty, RepoHeader, repoBranch, useCollapsedRepos } from './GroupDiff.tsx'
import { openQuietly } from '../platform/os.ts'
import { publishSurfaceReference } from '../nav/copySurface.ts'
import { changedFileFor, clearDiffFocus, focusedOpenFiles, useDiffFocusRequest } from './diffFocus.ts'
import { foldSearchText, matchFoldedSearchText, prepareSearchQuery } from '../../../../packages/koko-client/src/searchText.ts'
import { toast } from '../shell/toasts.tsx'
import { aheadLabel, batchVerbLabel, beginGitWrite, defaultIncludeUnstaged, discardBatchWarning, discardWarning, gitWriteBlocker, gitWriteHold, gitWriteKey, hasRemote, nextFileSelection, pruneFileSelection, selectedBatchPaths, selectionBlockerLine, stagedFiles, stagingBlocker, subscribeGitWrites, type FileSelectionClick } from '../environment/commitActions.ts'
import { copyText } from '../transcript/store.ts'
import { DiffCommentBar, DiffCommentCards, DiffCommentEditor, type CommentDraft } from './DiffComments.tsx'
import { CommitHistory } from './CommitHistory.tsx'
import { gitFolders } from '../environment/gitFolders.ts'
import { PickerChip } from '../kit/PickerChip.tsx'
import { A } from '../motion/actionGlyphs.ts'
import { revalidateDiffComments, staleDiffComments } from './diffCommentQueue.ts'
import { firstChangedLine } from './diffComments.ts'
import { parseUnifiedDiff } from '../shared/lib/diff.ts'

export function openWeb(url: string) {
  // Only web links from daemon records; never hand arbitrary schemes to the system.
  if (/^https?:\/\//i.test(url)) openQuietly(url)
}

/**
 * `list` (the dock's Changes tab): the environment, commit and pull request actions, then one row per changed file that opens
 * its diff as a tab (one click: the preview tab; a double click keeps it). `all` (the Changes tab beside the chat): every file's
 * diff, open. `path`: one file's diff tab.
 */
const FIND_FILE_CAP = 100

/** The identity a queued comment revalidates against: same source, same turn or commit. */
export function diffSourceKey(source: DiffSource): string {
  switch (source.kind) {
    case 'turn': return `turn:${source.turn_id ?? ''}`
    case 'commit': return `commit:${source.commit ?? ''}`
    case 'branch': return `branch:${source.base ?? ''}`
    default: return source.kind
  }
}

/** What each source includes, in one line under the picker. */
function sourceLabel(source: DiffSource, diff: ThreadDiff | null, turns: Checkpoint[], diffSource?: DiffSource | null): string {
  switch (source.kind) {
    case 'thread': return 'Thread changes: everything since this thread started'
    case 'turn': {
      const index = turns.findIndex((c) => c.turn_id === source.turn_id)
      return index >= 0 ? `Turn ${index + 1}: only what that turn changed` : 'One turn: only what that turn changed'
    }
    case 'uncommitted': return 'Uncommitted: working tree against HEAD, untracked files included'
    case 'staged': return 'Staged: the index against HEAD, unstaged and untracked excluded'
    case 'branch': {
      const base = source.base ?? diff?.base ?? 'the base branch'
      const mergeBase = diff && diffSource?.kind === 'branch' && (diffSource.base ?? null) === (source.base ?? null) ? `merge-base ${diff.from.slice(0, 7)}` : 'merge-base'
      return `Branch against ${base}, ${mergeBase} to working tree`
    }
    case 'commit': return 'One commit against its parent'
  }
}

const BASE_PAGE_SIZE = 32
const BASE_LIST_HEIGHT = 280

/**
 * The branch source's base picker. A short list stays a plain menu; a long one
 * gets the composer branch picker's search and paging, so every branch stays
 * reachable by name or by page and the footer says how many there are.
 */
export function DiffBaseMenu({ bases, base, automatic, onPick }: { bases: BranchInfo[]; base: string | null; automatic: string | null; onPick: (base: string | null) => void }) {
  const t = useTheme()
  const [open, setOpen] = useState(false)
  const [query, setQuery] = useState('')
  const [page, setPage] = useState(0)
  const candidates = useMemo(() => bases.filter((branch) => !branch.is_current), [bases])
  const long = candidates.length > BASE_PAGE_SIZE
  const searchable = long && !!query.trim()
  const index = useMemo(() => searchable ? candidates.map((branch) => ({
    branch, folded: foldSearchText(branch.name), exact: branch.name.normalize('NFC').toLowerCase(),
  })) : undefined, [candidates, searchable])
  const matches = useMemo(() => {
    if (!index) return candidates
    const needle = prepareSearchQuery(query)
    if (!needle.folded) return []
    const exact = []
    const folded = []
    for (const entry of index) {
      const match = matchFoldedSearchText(entry.folded, entry.exact, needle)
      if (match === null) continue
      if (match) exact.push(entry.branch)
      else folded.push(entry.branch)
    }
    return exact.concat(folded)
  }, [candidates, index, query])
  const start = Math.min(page, Math.max(0, Math.ceil(matches.length / BASE_PAGE_SIZE) - 1)) * BASE_PAGE_SIZE
  const emptyText = `No branches match “${query.trim()}”`
  const spoken = branchSpoken({ query, matches: matches.length, start, shown: Math.min(BASE_PAGE_SIZE, matches.length - start), emptyText })
  return <Menu align="end" minWidth={260} testId="diff-base-menu" open={open}
    onOpenChange={(next) => { setOpen(next); setPage(0); setQuery('') }}
    trigger={() => <Button size="sm" variant="ghost">{`Base: ${base ?? automatic ?? 'automatic'}`}</Button>}>
    <MenuItem id="base-automatic" label={`Automatic${automatic && !base ? ` · ${automatic}` : ''}`} checked={!base} onSelect={() => onPick(null)} />
    {long && <div style={{ display: 'flex', paddingLeft: 4, paddingRight: 4, paddingBottom: 4 }}>
      <SearchField testId="diff-base-search" label="Search branches" placeholder="Search branches" autoFocus width="100%" value={query} onChange={(value) => { setPage(0); setQuery(value) }}
        onSubmit={() => { const first = matches[start]; if (first) { setOpen(false); onPick(first.name) } }} />
    </div>}
    <div testId="diff-base-announcer" role="status" aria-live="polite" aria-label={spoken} style={{ position: 'absolute', left: 0, top: 0, width: 1, height: 1, opacity: 0, pointerEvents: 'none' }} />
    {matches.length === 0 && searchable
      ? <MenuItem id="base-nomatch" label={emptyText} disabled onSelect={() => {}} />
      : <div key={start} style={{ display: 'flex', flexDirection: 'column', maxHeight: BASE_LIST_HEIGHT, overflowY: 'scroll' }}>
        {matches.slice(start, start + BASE_PAGE_SIZE).map((branch) => <MenuItem key={branch.name} id={`base-${branch.name}`} testId={`diff-base-item-${branch.name}`} label={branch.name} checked={base === branch.name} onSelect={() => onPick(branch.name)} />)}
      </div>}
    {matches.length > BASE_PAGE_SIZE && <div style={{ display: 'flex', alignItems: 'center', justifyContent: 'space-between' }}>
      <MenuItem id="base-prev" testId="diff-base-prev" label="Previous" keepOpen disabled={start === 0} onSelect={() => setPage(start / BASE_PAGE_SIZE - 1)} />
      <Label color={t.textSecondary} size={12}>{`${start + 1}–${Math.min(start + BASE_PAGE_SIZE, matches.length)} of ${matches.length}`}</Label>
      <MenuItem id="base-next" testId="diff-base-next" label="Next" keepOpen disabled={start + BASE_PAGE_SIZE >= matches.length} onSelect={() => setPage(start / BASE_PAGE_SIZE + 1)} />
    </div>}
  </Menu>
}

export function DiffPane({ thread, onStats, mode = 'list', path, acceptDiffFocus = false }: { thread: Thread; onStats?: (adds: number, dels: number) => void; mode?: 'list' | 'all'; path?: string; /** The main Changes tab takes "Open diff" focus requests (#385); the dock's copy must not steal them. */ acceptDiffFocus?: boolean }) {
  const t = useTheme()
  const project = useApp(s => s.projects.find(p => p.id === thread.project_id))
  const settings = useDiffSettings()
  const layout = effectiveDiffLayout(thread.diff_layout, settings)
  const chooseLayout = (choice: DiffLayout | null) => {
    void updateThread(thread.id, { diff_layout: choice }, thread as StateThread).catch((e) => toastProblem(e, { action: 'remember the diff layout' }))
  }
  const [source, setSource] = useState<DiffSource>({ kind: 'thread' })
  const [turns, setTurns] = useState<Checkpoint[]>([])
  const [selectedCommit, setSelectedCommit] = useState('')
  // Commit history can read one of the chat's additional Git folders (#997).
  // The picker only shows when the daemon scopes history to a folder; an
  // older daemon would ignore root_id and show the main checkout.
  const historyFolders = gitFolders(thread, !!threadClientOrNull(thread.id)?.info?.features?.includes(PROJECT_ROOTS_GIT_HISTORY_FEATURE))
  const [historyRootId, setHistoryRootId] = useState<string | null>(null)
  const historyFolder = historyFolders.find((folder) => folder.root_id === historyRootId) ?? null
  const historyScope = source.kind === 'commit' && historyFolder ? { root_id: historyFolder.root_id } : {}
  const [bases, setBases] = useState<BranchInfo[]>([])
  const [branchBase, setBranchBase] = useState<string | null>(null)
  const [copying, setCopying] = useState(false)
  const [repoFilter, setRepoFilter] = useState<string | null>(null)
  const [pathFilter, setPathFilter] = useState('')
  const [findQuery, setFindQuery] = useState('')
  const [findPatches, setFindPatches] = useState<Map<string, string>>(new Map())
  const [findTruncated, setFindTruncated] = useState(false)
  const [findFailed, setFindFailed] = useState<Set<string>>(new Set())
  const [openFiles, setOpenFiles] = useState<Map<string, boolean>>(new Map())
  const [diff, setDiff] = useState<ThreadDiff | null>(null)
  // Which source `diff` was read for, so a focus request never applies to a stale source's file list.
  const [diffSource, setDiffSource] = useState<DiffSource | null>(null)
  const [git, setGit] = useState<GitStatus | null>(null)
  const [error, setError] = useState<unknown>(null)
  const [busy, setBusy] = useState<string | null>(null)
  const [confirmingDiscard, setConfirmingDiscard] = useState<string | null>(null)
  // Multi-file selection (#1623): one source section at a time, so the
  // staged and unstaged lists never mix. A plain click keeps a one-file
  // selection as the range anchor and still opens the file as today.
  const [selectedPaths, setSelectedPaths] = useState<ReadonlySet<string>>(new Set())
  const [selectionAnchor, setSelectionAnchor] = useState<string | null>(null)
  const [confirmingBatchDiscard, setConfirmingBatchDiscard] = useState(false)
  const [notice, setNotice] = useState<string | null>(null)
  const [generation, setGeneration] = useState(0)
  const [loaded, setLoaded] = useState(false)
  const refresh = useCallback(() => setGeneration((n) => n + 1), [])
  const live = useThreadLive(thread.id)
  const group = isGroupThread(thread)
  const writeKey = gitWriteKey(thread.id)
  const writeHold = useSyncExternalStore(subscribeGitWrites, () => gitWriteHold(writeKey))
  useEffect(() => {
    const client = threadClientOrNull(thread.id)
    if (!client) return
    let current = true
    void client.call('threads.checkpoints', { thread_id: thread.id }).then((result) => { if (current) setTurns(result.checkpoints) }, () => { /* no checkpoints yet */ })
    return () => { current = false }
  }, [thread.id, generation, live])
  useEffect(() => {
    if (source.kind !== 'branch' || bases.length) return
    let current = true
    void callThread(thread.id, 'git.branches', { project_id: thread.project_id, include_remote: true }).then((result) => { if (current) setBases(result.branches) }, () => { /* the automatic base still works without candidates */ })
    return () => { current = false }
  }, [thread.id, thread.project_id, source.kind, bases.length])
  // ⌘⇧C (#332): a commit or turn source's SHA is this surface's reference; other sources have none here
  // (a single-file diff tab's path comes from the tab itself).
  useEffect(() => {
    const checkpoint = source.kind === 'turn' ? turns.find((c) => c.turn_id === source.turn_id) : undefined
    const hash = source.kind === 'commit' ? source.commit : checkpoint?.after ?? checkpoint?.before
    publishSurfaceReference(`diff:${thread.id}:${mode}`, hash ? { kind: 'commit', text: hash } : null)
  }, [source, turns, thread.id, mode])
  useEffect(() => () => publishSurfaceReference(`diff:${thread.id}:${mode}`, null), [thread.id, mode])
  useEffect(() => { setFindPatches(new Map()); setFindFailed(new Set()); setFindTruncated(false) }, [generation])
  useEffect(() => { setFindTruncated(false) }, [source])
  useEffect(() => {
    const client = threadClientOrNull(thread.id)
    if (!client) return
    let current = true
    setError(null)
    // Latest successful commit wins (#1072): a status refresh that succeeds
    // still lands when a newer one failed or is still pending.
    const key = `diff:${thread.id}`
    const unsubscribe = gitStatusRefreshes.subscribe<GitStatus>(key, (status) => setGit(status))
    void gitStatusRefreshes.refresh(key, () => gitStatusMisses.read(
      // A deleted working folder answers the same until it is restored (#479): remembered for a short window.
      activeEnvironment().id,
      gitStatusMissKey(machineOfThreadId(thread.id) ?? 'local', thread.id),
      () => client.call('git.status', { thread_id: thread.id }),
    ), () => {}).then((result) => {
      if ('error' in result && current && gitStatusRefreshes.committedSequence(key) < result.sequence) setError(result.error ?? new Error('Unknown failure'))
    })
    // A commit or turn source with nothing picked yet waits for its picker data.
    if ((source.kind === 'commit' && !source.commit) || (source.kind === 'turn' && !source.turn_id)) return () => { current = false; unsubscribe() }
    void client.call('threads.diff', { thread_id: thread.id, source, include_patch: false, ...historyScope }).then(changes => {
      if (!current) return
      setDiff(changes); setDiffSource(source); setLoaded(true)
      if (source.kind === 'thread') onStats?.(changes.files.reduce((n, f) => n + f.additions, 0), changes.files.reduce((n, f) => n + f.deletions, 0))
    }, e => {
      if (!current) return
      // A new thread has no checkpoint yet; its project still has git status.
      if (!/no checkpoints yet/i.test(errorMessage(e))) setError(e ?? new Error('Unknown failure'))
      setLoaded(true)
    })
    return () => { current = false; unsubscribe() }
  }, [thread.id, generation, onStats, live, source, historyFolder?.root_id])
  useEffect(() => onOpenEvent((event) => {
    // A revert rewrites the workspace under an open diff: reload so thread/uncommitted sources show the
    // restored state and a discarded turn source switches to its discarded labeling without a manual refresh.
    if (event.thread_id === thread.id && (event.kind === 'turn_completed' || event.kind === 'turn_failed' || event.kind === 'workspace_reverted')) refresh()
  }), [thread.id, refresh])
  const selectDiscardedTurns = useMemo(() => {
    let seenBlocks: readonly Block[] | undefined
    let seenKey = ''
    let seenSet: ReadonlySet<string> = new Set()
    return (s: { open: { thread?: { id: string } | null; blocks: Block[] } }) => {
      if (s.open.thread?.id !== thread.id) {
        if (seenKey !== '') { seenKey = ''; seenSet = new Set() }
        return seenSet
      }
      const blocks = s.open.blocks
      if (blocks === seenBlocks) return seenSet
      seenBlocks = blocks
      const next = discardedTurnIds(blocks)
      const key = next.size === 0 ? '' : [...next].join('\0')
      if (key === seenKey) return seenSet
      seenKey = key
      seenSet = next
      return seenSet
    }
  }, [thread.id])
  const discardedTurns = useApp(selectDiscardedTurns)
  const sourceDiscarded = source.kind === 'turn' && !!source.turn_id && discardedTurns.has(source.turn_id)
  useEffect(() => { if (sourceDiscarded) staleDiffComments(thread.id, diffSourceKey(source)) }, [sourceDiscarded, source, thread.id])
  const run = async (kind: 'commit' | 'push' | 'pr') => {
    if (busy) return
    const endWrite = kind === 'pr' ? null : beginGitWrite(writeKey, kind === 'commit' ? 'Commit' : 'Push')
    if (kind !== 'pr' && !endWrite) return
    setBusy(kind); setNotice(null)
    try {
      if (kind === 'commit') {
        const staged = stagedFiles(git, group)
        const unstaged = git?.unstaged_files ?? (git?.files ?? []).filter((file) => file.unstaged || file.untracked).length
        const result = await callThread(thread.id, 'git.commit', { thread_id: thread.id, include_unstaged: defaultIncludeUnstaged(staged) })
        const ahead = aheadLabel(result.ahead ?? 0)
        setNotice(`Committed · ${result.message}${ahead ? ` · ${ahead}` : ''}${staged > 0 && unstaged > 0 ? ' · Unstaged changes stay in the working tree.' : ''}`)
      } else if (kind === 'push') {
        const result = await callThread(thread.id, 'git.push', { thread_id: thread.id })
        setNotice(result.cancelled ? 'Push cancelled · the remote may already have accepted it' : `Pushed · ${result.branch} → ${result.remote}`)
      } else {
        const result = await callThread(thread.id, 'github.pr.create', { thread_id: thread.id })
        autoFollowPull(thread.project_id, result)
        setNotice(`Pull request opened · #${result.number} ${result.title}`)
      }
      refresh()
    } catch (e) { toastProblem(e, kind === 'commit' ? { action: 'commit', projectId: thread.project_id } : kind === 'push' ? { action: 'push', projectId: thread.project_id } : { action: 'create the pull request', goal: 'create pull requests', projectId: thread.project_id }) } finally { endWrite?.(); setBusy(null) }
  }
  // Per-file staging (#109): only the uncommitted/staged sources describe the
  // index truthfully, and group threads stage per repository (not here yet).
  const fileStatus = new Map((git?.files ?? []).map((file) => [file.path, file]))
  const staging = !group && (source.kind === 'uncommitted' || source.kind === 'staged')
  const fileBlocked = !live ? 'This machine is away. Git actions pause until it reconnects.'
    : thread.subagent || thread.read_only ? 'This thread is read only.'
    : thread.moved ? 'This thread moved to another machine.'
    : thread.status === 'archived' ? 'This thread is archived.'
    : stagingBlocker(git, thread.status, false)
  const discardBlocked = fileBlocked ?? stagingBlocker(git, thread.status, true)
  const actOnFiles = async (kind: 'stage' | 'unstage' | 'discard', paths: string[]) => {
    if (!paths.length || busy) return
    const blocked = fileBlocked ?? (kind === 'discard' ? discardBlocked : null) ?? writeHold
    if (blocked) { setNotice(blocked); return }
    const endWrite = beginGitWrite(writeKey, kind === 'stage' ? 'Stage' : kind === 'unstage' ? 'Unstage' : 'Discard')
    if (!endWrite) { setNotice(gitWriteHold(writeKey)); return }
    setBusy(kind)
    try {
      const status = await callThread(thread.id, kind === 'stage' ? 'git.stage' : kind === 'unstage' ? 'git.unstage' : 'git.discard', { thread_id: thread.id, paths })
      setGit(status)
      setConfirmingDiscard(null)
      setConfirmingBatchDiscard(false)
      setSelectedPaths(new Set())
      setSelectionAnchor(null)
      const done = kind === 'stage' ? 'Staged' : kind === 'unstage' ? 'Unstaged' : 'Discarded'
      setNotice(paths.length === 1 ? `${done} ${paths[0]}` : `${done} ${paths.length} files`)
      refresh()
    } catch (e) { toastProblem(e, { action: paths.length === 1 ? `${kind} ${paths[0]}` : `${kind} ${paths.length} files`, projectId: thread.project_id }) } finally { endWrite(); setBusy(null) }
  }
  const actOnFile = (kind: 'stage' | 'unstage' | 'discard', filePath: string) => void actOnFiles(kind, [filePath])
  // Per-hunk and per-line staging (#109): the uncommitted source stages,
  // the staged source unstages. The daemon validates the fragment and
  // applies it to the index only.
  const actOnPatch = async (kind: 'stage' | 'unstage', filePath: string, patch: string, what: string): Promise<boolean> => {
    if (busy || fileBlocked) return false
    const endWrite = beginGitWrite(writeKey, kind === 'stage' ? `Stage ${what}` : `Unstage ${what}`)
    if (!endWrite) return false
    setBusy(kind)
    try {
      const status = await callThread(thread.id, kind === 'stage' ? 'git.stage' : 'git.unstage', { thread_id: thread.id, paths: [filePath], patch })
      setGit(status)
      setNotice(kind === 'stage' ? `Staged ${what} in ${filePath}` : `Unstaged ${what} in ${filePath}`)
      refresh()
      return true
    } catch (e) { toastProblem(e, { action: `${kind} ${what} in ${filePath}`, projectId: thread.project_id }); return false } finally { endWrite(); setBusy(null) }
  }
  const actOnHunk = (kind: 'stage' | 'unstage', filePath: string, patch: string, hunkIndex: number) => void actOnPatch(kind, filePath, patch, `hunk ${hunkIndex + 1}`)
  const actOnLines = (kind: 'stage' | 'unstage', filePath: string, patch: string, changed: number) => actOnPatch(kind, filePath, patch, `${changed} changed ${changed === 1 ? 'line' : 'lines'}`)
  const fileActions = (file: FileChange) => staging && fileStatus.get(file.path)
    ? { status: fileStatus.get(file.path)!, busy: !!busy || !!writeHold || !!fileBlocked, blocked: writeHold ?? fileBlocked, discardBlocked, confirming: confirmingDiscard === file.path, onAct: actOnFile, onConfirmDiscard: () => setConfirmingDiscard(file.path), onCancelDiscard: () => setConfirmingDiscard(null), hunkKind: source.kind === 'staged' ? 'unstage' as const : 'stage' as const, onActHunk: actOnHunk, onActLines: actOnLines }
    : undefined
  const allFiles = useMemo(() => (diff?.files ?? []).filter((file) => !path || file.path === path), [diff, path])
  // Hand-written files first, generated files last (group rows order within each repository).
  const sourceFiles = useMemo(() => orderFilesGeneratedLast(repoFilter ? allFiles.filter((file) => (file.repo ?? '') === repoFilter) : allFiles), [allFiles, repoFilter])
  // Path filter (#1624): narrows the visible list only. Stage, discard and
  // commit still act on the files the person picks, or the whole tree.
  const filtering = !path && pathFilter.trim().length > 0
  const files = useMemo(() => filtering ? filterFiles(sourceFiles, pathFilter) : sourceFiles, [sourceFiles, filtering, pathFilter])
  // Selection follows the visible order and drops paths a refresh removed.
  const visiblePaths = useMemo(() => files.map((file) => file.path), [files])
  useEffect(() => {
    setSelectedPaths((current) => {
      const next = pruneFileSelection(current, visiblePaths)
      return next.size === current.size ? current : next
    })
  }, [visiblePaths])
  useEffect(() => { setSelectedPaths(new Set()); setSelectionAnchor(null); setConfirmingBatchDiscard(false) }, [thread.id, source.kind])
  const selectedFiles = files.filter((file) => selectedPaths.has(file.path))
  const multiSelected = staging && mode === 'list' && selectedFiles.length > 1
  const clickFile = (file: FileChange, click: FileSelectionClick) => {
    const next = nextFileSelection(visiblePaths, selectedPaths, selectionAnchor, file.path, click)
    setSelectedPaths(next.selected)
    setSelectionAnchor(next.anchor)
    setConfirmingBatchDiscard(false)
  }
  // A mixed staged and unstaged selection stages or unstages only its
  // subset, so each verb label names the count it acts on. Discard's
  // warning, button and acted paths all read the one discard list.
  const selectedStatuses = selectedFiles.map((file) => fileStatus.get(file.path))
  const stagePaths = selectedBatchPaths(selectedStatuses, 'stage')
  const unstagePaths = selectedBatchPaths(selectedStatuses, 'unstage')
  const discardStatuses = selectedStatuses.filter((status) => !!status)
  const discardPaths = discardStatuses.map((status) => status.path)
  // A group thread groups its files under one header per repository (`GroupDiff.tsx`).
  const included = includedMembers(thread.members)
  const { collapsed, toggle, expand } = useCollapsedRepos()
  const focusRequest = useDiffFocusRequest()
  const { renderer } = useGpuix()
  const changeRowRefs = useRef(new Map<string, PublicInstance>())
  // Arrow keys travel the list; with Shift the range extends from the anchor.
  const moveSelectionFocus = (file: FileChange, direction: 1 | -1, extend: boolean) => {
    const index = visiblePaths.indexOf(file.path)
    const target = visiblePaths[Math.max(0, Math.min(visiblePaths.length - 1, index + direction))]
    if (!target || target === file.path) return
    const element = changeRowRefs.current.get(target)
    if (element) renderer?.focusElement?.(element.id)
    if (extend) {
      const next = nextFileSelection(visiblePaths, selectedPaths, selectionAnchor ?? file.path, target, 'range')
      setSelectedPaths(next.selected)
      setSelectionAnchor(next.anchor)
      setConfirmingBatchDiscard(false)
    }
  }
  const listRef = useRef<PublicInstance | null>(null)
  // One width observer for the entire list, independent of the number of files.
  const [listWidth, setListWidth] = useState(0)
  const hasRows = files.length > 0
  useEffect(() => {
    if (!renderer || !listRef.current || !hasRows || mode !== 'all') return
    return observeElementBounds(renderer, listRef.current.id, ({ rect }) => {
      if (rect) setListWidth(rect.width)
    })
  }, [renderer, hasRows, mode])
  const focusSeeded = useRef(0)
  const focusRefreshed = useRef<{ nonce: number; diff: ThreadDiff | null } | null>(null)
  const rows = group && !path ? groupDiffRows({ files }, thread.members ?? [], collapsed) : null
  const changedRepos = new Set(allFiles.map((f) => f.repo ?? '')).size
  const dirty = group ? groupDirty(thread, diff, git) : { files: 0, repos: 0 }
  const blocker = gitWriteBlocker(git, thread.status, group)
  const remote = hasRemote(git, group)
  const barBlocker = selectionBlockerLine(fileBlocked ?? writeHold, fileBlocked ? null : discardBlocked, git?.is_git && !group ? blocker ?? writeHold : null)
  const repoNames = useMemo(() => diffRepoOptions(allFiles.map((f) => f.repo ?? ''), repoFilter), [allFiles, repoFilter])
  // Find in diff: patches load for the first FIND_FILE_CAP text files; matches unfold their file.
  const searching = mode === 'all' && findQuery.trim().length > 0
  useEffect(() => {
    if (!searching) return
    let current = true
    const wanted = files.filter((f) => !f.binary).slice(0, FIND_FILE_CAP).filter((f) => !findPatches.has(f.path))
    if (!wanted.length) return
    void (async () => {
      for (const file of wanted) {
        if (!current) return
        try {
          const result = await callThread(thread.id, 'threads.diff', { thread_id: thread.id, source, path: file.path, include_patch: true, ...historyScope })
          if (current) { setFindPatches((map) => new Map(map).set(file.path, result.patch)); if (result.patch_truncated) setFindTruncated(true) }
        } catch { if (current) setFindFailed((set) => new Set(set).add(file.path)) /* a file that fails to load simply has no matches */ }
      }
    })()
    return () => { current = false }
  }, [searching, files, findPatches, source, thread.id, historyFolder?.root_id])
  // Only visible files count: loaded patches outlive a path filter change.
  const matches = useMemo(() => searching ? findInVisiblePatches(findPatches, files.map((f) => f.path), findQuery) : new Map<string, ReturnType<typeof findInPatch>>(), [searching, findPatches, files, findQuery])
  const matchTotal = [...matches.values()].reduce((n, m) => n + m.count, 0)
  // Patches load one file at a time; the spoken count waits for the last one instead of announcing partial totals.
  const findLoading = searching && files.filter((f) => !f.binary).slice(0, FIND_FILE_CAP).some((f) => !findPatches.has(f.path) && !findFailed.has(f.path))
  const findCountText = `${matchTotal} ${matchTotal === 1 ? 'match' : 'matches'}${files.filter((f) => !f.binary).length > FIND_FILE_CAP ? ` in first ${FIND_FILE_CAP} files` : ''}${findTruncated ? ' · some files truncated' : ''}`
  // Generated files start collapsed; a file opened as its own tab (`path`) was chosen explicitly and follows the standing default. An explicit toggle in this view always wins.
  const startsGenerated = (file: FileChange) => !path && isGeneratedFile(file)
  const fileOpen = (file: FileChange) => searching && (matches.get(file.path)?.count ?? 0) > 0 ? true : diffFileOpen(openFiles, file.path, startsGenerated(file), settings.defaultOpen)
  const toggleFile = (file: FileChange) => setOpenFiles((map) => toggleDiffFileOpen(map, file.path, startsGenerated(file), settings.defaultOpen))
  const pickSource = (kind: string) => {
    setFindPatches(new Map()); setFindFailed(new Set())
    if (kind === 'turn') setSource({ kind: 'turn', turn_id: turns.at(-1)?.turn_id ?? '' })
    else if (kind === 'commit') setSource({ kind: 'commit', commit: selectedCommit })
    else if (kind === 'branch') setSource({ kind: 'branch', base: branchBase })
    else setSource({ kind } as DiffSource)
  }
  const pickBase = (base: string | null) => { setFindPatches(new Map()); setFindFailed(new Set()); setBranchBase(base); setSource({ kind: 'branch', base }) }
  const pickCommit = useCallback((commit: GitLogEntry) => {
    setFindPatches(new Map()); setFindFailed(new Set())
    setSelectedCommit(commit.hash)
    setSource({ kind: 'commit', commit: commit.hash })
  }, [])
  // Copy the whole source as one patch. The verdict refuses truncated or
  // binary diffs outright: a partial patch that silently drops hunks is
  // worse than none.
  const copyPatch = async () => {
    if (copying) return
    setCopying(true)
    try {
      const result = await callThread(thread.id, 'threads.diff', { thread_id: thread.id, source, include_patch: true, ...historyScope })
      const verdict = patchCopyVerdict(result)
      if (!verdict.ok) { toast.warning(verdict.reason); return }
      if (await copyText(verdict.patch)) toast.success('Patch copied')
    } catch (e) { toastProblem(e, { action: 'copy the patch' }) } finally { setCopying(false) }
  }
  // "Open diff" from a chat file link (#385): show the thread source (the one the menu checked), fold
  // every other file, expand the named one and scroll it into view. Each step returns so the next
  // render carries it before the scroll measures row heights.
  useEffect(() => {
    if (!acceptDiffFocus || mode !== 'all' || path || !focusRequest || focusRequest.threadId !== thread.id) return
    if (source.kind !== 'thread') { setSource({ kind: 'thread' }); return }
    if (!loaded || !diff || diffSource?.kind !== 'thread') return
    const file = changedFileFor(diff.files, focusRequest.path)
    if (!file) {
      // This pane may hold a stale list; reload once before giving up on the request.
      if (focusRefreshed.current?.nonce !== focusRequest.nonce) { focusRefreshed.current = { nonce: focusRequest.nonce, diff }; refresh() }
      else if (focusRefreshed.current.diff !== diff) { clearDiffFocus(focusRequest); toast('That file has no diff in this thread anymore.') }
      return
    }
    if (repoFilter && (file.repo ?? '') !== repoFilter) { setRepoFilter(null); return }
    if (findQuery) { setFindQuery(''); return }
    if (pathFilter) { setPathFilter(''); return }
    if (group && file.repo && collapsed.has(file.repo)) { expand(file.repo); return }
    if (focusSeeded.current !== focusRequest.nonce) {
      focusSeeded.current = focusRequest.nonce
      setOpenFiles(focusedOpenFiles(diff.files, file.path))
      return
    }
    const index = rows ? rows.findIndex((row) => row.kind === 'file' && row.file.path === file.path) : files.findIndex((candidate) => candidate.path === file.path)
    if (index < 0 || !listRef.current) return
    renderer?.scrollToItem?.(listRef.current.id, index)
    clearDiffFocus(focusRequest)
  }, [acceptDiffFocus, mode, path, focusRequest, thread.id, source.kind, loaded, diff, diffSource, repoFilter, findQuery, pathFilter, group, collapsed, expand, rows, files, renderer, refresh])
  return <>
    {mode === 'list' && <>
    <div {...ISLAND} style={{ display: 'flex', flexDirection: 'column', width: '100%', gap: 2, padding: 6, flexShrink: 0 }}>
      <Label color={t.textSecondary} size={14} lineHeight={21} style={{ paddingLeft: 8, paddingTop: 2, paddingBottom: 2, opacity: 0.4 }}>Environment</Label>
      <EnvironmentRow icon={group ? (thread.worktree ? N.worktree : N.folders) : N.laptop} label={project?.name ?? 'Local'} trailing={group ? repoBadge(included.length) : 'Local'} />
      {group && <>
        <EnvironmentRow icon={N.branch} label={thread.worktree?.branch ?? git?.branch ?? 'detached'} trailing={`in ${repoBadge(included.length)}`} />
        <EnvironmentRow icon={DOCK_ICONS.commit} label={busy === 'commit' ? 'Committing…' : 'Commit'} disabled={!!busy || dirty.files === 0 || !!blocker || !!writeHold} detail={blocker ?? writeHold ?? (stagedFiles(git, true) > 0 ? `${stagedFiles(git, true)} staged only, unstaged stays` : undefined)} onClick={() => void run('commit')} testId="dock-commit" trailing={dirty.files ? commitDetail(dirty.files, dirty.repos) : undefined} />
        {remote && <EnvironmentRow icon={N.arrowUp} label={busy === 'push' ? 'Pushing…' : 'Push'} disabled={!!busy || !!blocker || !!writeHold} detail={writeHold ?? undefined} onClick={() => void run('push')} testId="dock-push" />}
        <GroupEnvironmentRows
          thread={thread}
          diff={diff}
          git={git}
          onChanged={refresh}
          divider={<div style={{ height: 1, marginTop: 4, marginBottom: 4, backgroundColor: t.borderLight }} />}
          title={(text) => <Label color={t.textSecondary} size={13} lineHeight={19.5} style={{ paddingLeft: 8, paddingTop: 4, paddingBottom: 4, opacity: 0.4 }}>{text}</Label>}
          row={({ key, ...props }) => <EnvironmentRow key={key} {...props} />}
        />
      </>}
      {git?.is_git && !group && <>
        <EnvironmentRow icon={N.branch} label={git.branch ?? 'detached'} trailing={`${git.ahead ? `↑${git.ahead}` : ''}${git.behind ? ` ↓${git.behind}` : ''}`} />
        <EnvironmentRow icon={DOCK_ICONS.commit} label={busy === 'commit' ? 'Committing…' : 'Commit'} disabled={!!busy || git.dirty_files === 0 || !!blocker || !!writeHold} detail={blocker ?? writeHold ?? ((git.staged_files ?? 0) > 0 && (git.unstaged_files ?? 0) > 0 ? `${git.staged_files} staged only, unstaged stays` : undefined)} onClick={() => void run('commit')} testId="dock-commit" trailing={git.dirty_files ? String(git.dirty_files) : undefined} />
        {remote && <EnvironmentRow icon={N.arrowUp} label={busy === 'push' ? 'Pushing…' : 'Push'} disabled={!!busy || !!blocker || !!writeHold} detail={writeHold ?? (git.behind > 0 ? `${git.remote ?? 'origin'}/${git.branch ?? ''} has commits this branch does not` : undefined)} onClick={() => void run('push')} testId="dock-push" trailing={git.ahead ? `↑${git.ahead}` : undefined} />}
        {git.remote_url && <>
          <div style={{ height: 1, marginTop: 4, marginBottom: 4, backgroundColor: t.borderLight }} />
          <Label color={t.textSecondary} size={13} lineHeight={19.5} style={{ paddingLeft: 8, paddingTop: 4, paddingBottom: 4, opacity: 0.4 }}>Repository</Label>
          <EnvironmentRow icon={N.repo} label={git.remote_url.replace(/.*[:/](.*?\/[^/]+?)(?:\.git)?$/, '$1')} onClick={() => openWeb(git.remote_url!.replace(/^git@([^:]+):/, 'https://$1/').replace(/\.git$/, ''))} />
        </>}
        <div style={{ height: 1, marginTop: 4, marginBottom: 4, backgroundColor: t.borderLight }} />
        <Label color={t.textSecondary} size={13} lineHeight={19.5} style={{ paddingLeft: 8, paddingTop: 4, paddingBottom: 4, opacity: 0.4 }}>Pull request</Label>
        {git.pull_request ? <EnvironmentRow icon={N.pullRequest} label={`#${git.pull_request.number} ${git.pull_request.title}`} onClick={() => openWeb(git.pull_request!.url)} /> : <EnvironmentRow icon={N.pullRequest} label={busy === 'pr' ? 'Creating…' : 'Create pull request'} disabled={!!busy} onClick={() => void run('pr')} testId="dock-create-pr" />}
      </>}
    </div>
    <div style={{ height: 1, marginLeft: 6, marginRight: 6, marginTop: 4, marginBottom: 4, backgroundColor: t.borderLight }} />
    </>}
    {error != null && <div style={{ padding: 8 }}><ProblemRow {...problemProps(describe(error, { action: 'load the changes', goal: 'see the changes' }), { retry: refresh, projectId: thread.project_id }, 'dock-diff-problem')} /></div>}
    {notice && <Label color={t.textSecondary} size={11} style={{ padding: 12 }}>{notice}</Label>}
    {!path && <div style={{ display: 'flex', flexDirection: 'column', gap: 4, paddingLeft: 8, paddingRight: 8, paddingTop: 4, flexShrink: 0 }}>
      <div style={{ display: 'flex', alignItems: 'center', gap: 6 }}>
        <Segmented testId="diff-source" aria-label="Diff source" size="sm" segmentPadX={7} value={source.kind} onChange={pickSource} options={[
          { value: 'thread', label: 'Thread' },
          { value: 'turn', label: 'Turn', unavailable: turns.length ? null : 'No turns yet' },
          ...(group ? [] : [{ value: 'uncommitted', label: 'Uncommitted' }, { value: 'staged', label: 'Staged' }, { value: 'branch', label: 'Branch' }, { value: 'commit', label: 'Commit' }]),
        ]} />
        <div style={{ flexGrow: 1 }} />
        <Menu align="end" minWidth={240} testId="diff-display-menu" trigger={() => <IconButton icon={DOCK_ICONS.display} motion="diffDisplay" label="Diff display options" />}>
          <MenuLabel>Layout for this thread</MenuLabel>
          <MenuItem id="layout-default" testId="layout-default" label={`Default (${settings.layout === 'split' ? 'Side by side' : 'Unified'})`} checked={!thread.diff_layout} onSelect={() => chooseLayout(null)} />
          <MenuItem id="layout-unified" testId="layout-unified" label="Unified" checked={thread.diff_layout === 'unified'} onSelect={() => chooseLayout('unified')} />
          <MenuItem id="layout-split" testId="layout-split" label="Side by side" checked={thread.diff_layout === 'split'} onSelect={() => chooseLayout('split')} />
          <MenuSeparator />
          <MenuLabel>Palette</MenuLabel>
          <MenuItem id="palette-default" label="Default" checked={settings.palette === 'default'} onSelect={() => setDiffSettings({ palette: 'default' })} />
          <MenuItem id="palette-colorblind" label="Colorblind-friendly" checked={settings.palette === 'colorblind'} onSelect={() => setDiffSettings({ palette: 'colorblind' })} />
          <MenuSeparator />
          <MenuCheckboxItem id="hide-whitespace" label="Hide whitespace-only changes" checked={settings.hideWhitespace} onCheckedChange={(value) => setDiffSettings({ hideWhitespace: value })} />
          <MenuCheckboxItem id="word-diff" testId="diff-word-diff" label="Word-level changes" checked={settings.wordDiff} onCheckedChange={(value) => setDiffSettings({ wordDiff: value })} />
          <MenuCheckboxItem id="rich-markdown" testId="diff-rich-markdown" label="Rich Markdown preview" checked={settings.richMarkdown} onCheckedChange={(value) => setDiffSettings({ richMarkdown: value })} />
          <MenuCheckboxItem id="default-open" label="Files open by default" checked={settings.defaultOpen} onCheckedChange={(value) => setDiffSettings({ defaultOpen: value })} />
          <MenuSeparator />
          <MenuItem id="copy-patch" testId="diff-copy-patch" label={copying ? 'Copying…' : 'Copy patch'} disabled={copying || !sourceFiles.length} onSelect={() => void copyPatch()} />
        </Menu>
      </div>
      <div style={{ display: 'flex', alignItems: 'center', gap: 6 }}>
        <Label color={t.textTertiary} size={11} truncate style={{ flexGrow: 1 }}>{sourceLabel(source, diff, turns, diffSource)}</Label>
        {source.kind === 'turn' && turns.length > 0 && <Menu align="end" minWidth={260} testId="diff-turn-menu" trigger={() => <Button size="sm" variant="ghost">Choose turn</Button>}>
          {turns.map((checkpoint, i) => <MenuItem key={checkpoint.turn_id} id={`turn-${checkpoint.turn_id}`} label={`Turn ${i + 1} · ${new Date(checkpoint.created_at).toLocaleTimeString([], { hour: '2-digit', minute: '2-digit' })}${discardedTurns.has(checkpoint.turn_id) ? ' · discarded' : ''}`} checked={source.turn_id === checkpoint.turn_id} onSelect={() => { setFindPatches(new Map()); setFindFailed(new Set()); setSource({ kind: 'turn', turn_id: checkpoint.turn_id }) }} />)}
        </Menu>}
        {source.kind === 'branch' && <DiffBaseMenu bases={bases} base={source.base ?? null} automatic={diff?.base ?? null} onPick={pickBase} />}
        {source.kind === 'commit' && historyFolders.length > 0 && <Menu align="end" minWidth={260} testId="diff-history-folder-menu" trigger={(open) => <PickerChip bare icon={A.foldersPicker} motion="foldersPicker" open={open} truncate maxWidth={140} label={`Folder: ${historyFolder?.alias ?? 'Main'}`}>{historyFolder?.alias ?? 'Main'}</PickerChip>}>
          <MenuLabel>History in</MenuLabel>
          <MenuItem id="main" label="Main folder" description="The chat's working folder" checked={!historyFolder} onSelect={() => { setSelectedCommit(''); setSource({ kind: 'commit', commit: '' }); setHistoryRootId(null) }} />
          {historyFolders.map((folder) => <MenuItem key={folder.root_id} id={folder.root_id} testId={`diff-history-folder-${folder.alias}`} label={folder.alias} description={folder.effective_path} checked={historyFolder?.root_id === folder.root_id} onSelect={() => { setSelectedCommit(''); setSource({ kind: 'commit', commit: '' }); setHistoryRootId(folder.root_id) }} />)}
        </Menu>}
      </div>
      {group && repoNames && <div style={{ display: 'flex', alignItems: 'center', gap: 4 }}>
        <Label color={t.textTertiary} size={11}>Repository</Label>
        <Segmented testId="diff-repo-filter" aria-label="Repository filter" size="sm" value={repoFilter ?? ''} onChange={(value) => setRepoFilter(value || null)} options={[{ value: '', label: 'All' }, ...repoNames.map((repo) => ({ value: repo, label: repo.split('/').pop() ?? repo }))]} />
      </div>}
      <div style={{ display: 'flex', alignItems: 'center', gap: 6 }}>
        <div style={{ flexGrow: 1, minWidth: 0 }}><SearchField label="Filter files" testId="diff-files-filter" value={pathFilter} onChange={setPathFilter} placeholder="Filter files" size="sm" width="100%" /></div>
        <div testId="diff-files-filter-count" role="status" aria-live="polite" aria-label={diffFilesSpoken({ ready: loaded && error == null, shown: files.length, total: allFiles.length, repository: repoFilter, pathFiltering: filtering })} style={{ display: 'flex', flexShrink: 0 }}>{filtering && !files.length && <Label color={t.textTertiary} size={11}>{`${files.length} of ${allFiles.length}`}</Label>}</div>
      </div>
      {mode === 'all' && <div style={{ display: 'flex', alignItems: 'center', gap: 6 }}>
        <div style={{ flexGrow: 1, minWidth: 0 }}><SearchField label="Find in diff" testId="diff-find" value={findQuery} onChange={setFindQuery} placeholder="Find in diff" size="sm" width="100%" /></div>
        <div testId="diff-find-count" role="status" aria-live="polite" aria-label={searching ? (findLoading ? 'Searching.' : findCountText) : ''} style={{ display: 'flex', flexShrink: 0 }}>{searching && <Label color={t.textTertiary} size={11}>{findCountText}</Label>}</div>
      </div>}
    </div>}
    {!path && source.kind === 'commit' && <div style={{ paddingLeft: 8, paddingRight: 8, paddingTop: 4, flexShrink: 0 }}>
      <CommitHistory threadId={thread.id} rootId={historyFolder?.root_id} selected={source.commit} onSelect={pickCommit} refreshKey={generation} height={mode === 'list' ? 220 : 264} />
    </div>}
    {mode === 'all' && <DiffCommentBar threadId={thread.id} />}
    {sourceDiscarded && <div testId="diff-discarded-turn" style={{ display: 'flex', alignItems: 'center', gap: 6, paddingLeft: 12, paddingRight: 12, paddingTop: 6, paddingBottom: 6, marginLeft: 8, marginRight: 8, marginTop: 6, borderRadius: 6, borderWidth: 1, borderColor: t.border, flexShrink: 0 }}><Label color={t.textSecondary} size={11}>Discarded turn, these changes were reverted and are not in the workspace. You are viewing the historical patch.</Label></div>}
    {!files.length ? loaded && error == null ? <div style={{ display: 'flex', flexGrow: 1, alignItems: 'center', justifyContent: 'center', paddingLeft: 20, paddingRight: 20 }}><Label color={t.textSecondary} size={12} style={{ textAlign: 'center', opacity: 0.7 }}>{filtering && sourceFiles.length ? 'No files match this filter.' : diffRepoEmptyLabel(repoFilter, allFiles.length) ?? (source.kind === 'thread' ? 'No changes yet. Files the agent edits in this thread show up here with their diff.' : `No changes in this source. ${sourceLabel(source, diff, turns, diffSource)}.`)}</Label></div> : null : <>
      <div style={{ display: 'flex', height: 38, flexShrink: 0, alignItems: 'center', gap: 6, paddingLeft: 14, paddingRight: 6 }}>
        <Icon source={N.pencil} size={14} color={t.text} />
        <Label color={t.text} size={14} lineHeight={21} style={{ flexGrow: group ? 0 : 1 }}>{filtering ? `${files.length} of ${sourceFiles.length} files` : `${files.length} ${files.length === 1 ? 'file' : 'files'} changed`}</Label>
        <Label color={t.green} size={11}>{`+${files.reduce((n, f) => n + f.additions, 0)}`}</Label>
        <Label color={t.red} size={11}>{`−${files.reduce((n, f) => n + f.deletions, 0)}`}</Label>
        {group && <Label color={t.textTertiary} size={11} truncate style={{ flexGrow: 1 }}>{`· ${changedReposLabel(changedRepos, included.length)}`}</Label>}
        {mode === 'list' ? <Button size="sm" variant="ghost" testId="dock-diff-open-all" onClick={() => openDockFile(thread.id, 'diff:')}>Open all</Button> : <>
          <Button size="sm" variant="ghost" testId="diff-expand-all" onClick={() => setOpenFiles((map) => setAllDiffFilesOpen(map, files.map((file) => file.path), true))}>Expand</Button>
          <Button size="sm" variant="ghost" testId="diff-collapse-all" onClick={() => setOpenFiles((map) => setAllDiffFilesOpen(map, files.map((file) => file.path), false))}>Collapse</Button>
        </>}
      </div>
      {multiSelected && <div testId="changes-selection-bar" style={{ display: 'flex', flexDirection: 'column', gap: 4, marginLeft: 6, marginRight: 6, marginBottom: 4, paddingLeft: 8, paddingRight: 6, paddingTop: 6, paddingBottom: 6, borderRadius: 6, backgroundColor: t.buttonSecondary, flexShrink: 0 }}>
        {confirmingBatchDiscard ? <>
          <Label size={12} color={t.text}>{discardBatchWarning(discardStatuses)}</Label>
          {barBlocker && <Label size={11} color={t.textSecondary}>{barBlocker}</Label>}
          <div style={{ display: 'flex', justifyContent: 'flex-end', gap: 4 }}>
            <Button size="sm" variant="ghost" disabled={!!busy} onClick={() => setConfirmingBatchDiscard(false)}>Cancel</Button>
            <Button size="sm" variant="destructive" disabled={!!busy || !!discardBlocked || !!writeHold} testId="changes-discard-selected-yes" onClick={() => void actOnFiles('discard', discardPaths)}>{batchVerbLabel(discardStatuses.every((status) => status.untracked) ? 'Delete' : 'Discard', discardPaths.length, selectedFiles.length)}</Button>
          </div>
        </> : <>
          <div style={{ display: 'flex', alignItems: 'center', gap: 4, flexWrap: 'wrap' }}>
            <Label size={12} color={t.text} style={{ flexGrow: 1 }}>{`${selectedFiles.length} selected`}</Label>
            {stagePaths.length > 0 && <Button size="sm" variant="ghost" disabled={!!busy || !!fileBlocked || !!writeHold} testId="changes-stage-selected" onClick={() => void actOnFiles('stage', stagePaths)}>{batchVerbLabel('Stage', stagePaths.length, selectedFiles.length)}</Button>}
            {unstagePaths.length > 0 && <Button size="sm" variant="ghost" disabled={!!busy || !!fileBlocked || !!writeHold} testId="changes-unstage-selected" onClick={() => void actOnFiles('unstage', unstagePaths)}>{batchVerbLabel('Unstage', unstagePaths.length, selectedFiles.length)}</Button>}
            <Button size="sm" variant="ghost" danger disabled={!!busy || !!discardBlocked || !!writeHold} testId="changes-discard-selected" onClick={() => setConfirmingBatchDiscard(true)}>{batchVerbLabel('Discard', discardPaths.length, selectedFiles.length)}</Button>
            <Button size="sm" variant="ghost" disabled={!!busy} testId="changes-clear-selection" onClick={() => { setSelectedPaths(new Set()); setSelectionAnchor(null) }}>Clear</Button>
          </div>
          {barBlocker && <Label size={11} color={t.textSecondary}>{barBlocker}</Label>}
        </>}
      </div>}
      <virtual-list {...PR_SCROLL_LAYOUT} overdraw={0} ref={listRef} testId={mode === 'list' ? 'dock-diff-list' : 'diff-tab-list'} style={{ flexGrow: 1, minHeight: 0, width: '100%' }}>
        {rows
          ? rows.map((row) => row.kind === 'repo'
            ? <div key={`repo:${row.group.repo.path}`}><RepoHeader group={row.group} open={row.open} branch={repoBranch(thread, git, row.group.repo.path)} onToggle={() => toggle(row.group.repo.path)} /></div>
            : mode === 'list'
              ? <ChangeRow key={row.file.path} file={row.file} threadId={thread.id} repo={row.repo} />
              : <FileDiff listWidth={listWidth} key={`${diff?.to}:${generation}:${row.file.path}`} file={row.file} threadId={thread.id} source={source} rootId={historyFolder?.root_id} diffRange={diffRangeFor(diff, row.file)} open={fileOpen(row.file)} onToggle={() => toggleFile(row.file)} layout={layout} patchOverride={findPatches.get(row.file.path)} match={matches.get(row.file.path)} query={searching ? findQuery : ''} />)
          : files.map((file) => mode === 'list'
            ? <ChangeRow key={file.path} file={file} threadId={thread.id} actions={multiSelected ? undefined : fileActions(file)} selected={staging && selectedPaths.has(file.path)} onSelect={staging ? (click) => clickFile(file, click) : undefined} onMove={staging ? (direction, extend) => moveSelectionFocus(file, direction, extend) : undefined} rowRef={(element) => { if (element) changeRowRefs.current.set(file.path, element); else changeRowRefs.current.delete(file.path) }} />
            : <FileDiff listWidth={listWidth} key={`${diff?.to}:${generation}:${file.path}`} file={file} threadId={thread.id} source={source} rootId={historyFolder?.root_id} diffRange={diffRangeFor(diff, file)} open={fileOpen(file)} onToggle={() => toggleFile(file)} layout={layout} patchOverride={findPatches.get(file.path)} match={matches.get(file.path)} query={searching ? findQuery : ''} actions={fileActions(file)} />)}
      </virtual-list>
    </>}
  </>
}

export interface FileGitActions {
  status: GitFileStatus
  busy: boolean
  /** Why stage and unstage pause, shown in place of the file state. */
  blocked?: string | null
  /** Why discard pauses when stage and unstage still work, such as a git operation. */
  discardBlocked?: string | null
  confirming: boolean
  onAct: (kind: 'stage' | 'unstage' | 'discard', path: string) => void
  onConfirmDiscard: () => void
  onCancelDiscard: () => void
  /** Which way hunks move in this source: stage from uncommitted, unstage from staged. */
  hunkKind?: 'stage' | 'unstage'
  onActHunk?: (kind: 'stage' | 'unstage', path: string, patch: string, hunkIndex: number) => void
  /** Stage or unstage the picked lines only. Resolves true when it landed, so the pick can close. */
  onActLines?: (kind: 'stage' | 'unstage', path: string, patch: string, changed: number) => Promise<boolean>
}

/** Stage / Unstage / Discard for one file, with the discard confirmation naming what is lost. Short labels at rest; the consequence lives in the confirmation. */
export function FileGitActionRow({ file, actions }: { file: FileChange; actions: FileGitActions }) {
  const t = useTheme()
  const { status, busy, blocked, discardBlocked, confirming } = actions
  if (confirming) return <div testId={`discard-confirm-${file.path}`} style={{ display: 'flex', flexDirection: 'column', gap: 6, paddingLeft: 10, paddingRight: 10, paddingTop: 6, paddingBottom: 6 }}>
    <Label size={12} color={t.text}>{discardWarning(status)}</Label>
    {(blocked ?? discardBlocked) && <Label size={11} color={t.textSecondary}>{blocked ?? discardBlocked}</Label>}
    <div style={{ display: 'flex', justifyContent: 'flex-end', gap: 4 }}>
      <Button size="sm" variant="ghost" disabled={busy} onClick={actions.onCancelDiscard}>Cancel</Button>
      <Button size="sm" variant="destructive" disabled={busy || !!discardBlocked} testId={`discard-yes-${file.path}`} onClick={() => actions.onAct('discard', file.path)}>{status.untracked ? 'Delete' : 'Discard'}</Button>
    </div>
  </div>
  return <div style={{ display: 'flex', alignItems: 'center', gap: 4, paddingLeft: 10, paddingRight: 6, paddingTop: 4, paddingBottom: 4 }}
    onMouseDown={(e) => (e as { stopPropagation?: () => void }).stopPropagation?.()}
    onClick={(e) => (e as { stopPropagation?: () => void }).stopPropagation?.()}>
    <Label size={11} color={t.textTertiary} style={{ flexGrow: 1 }}>{blocked ?? discardBlocked ?? (status.conflicted ? 'Conflicted' : status.untracked ? 'Untracked' : status.staged && status.unstaged ? 'Staged + unstaged' : status.staged ? 'Staged' : 'Unstaged')}</Label>
    {(status.unstaged || status.untracked) && <Button size="sm" variant="ghost" disabled={busy} testId={`stage-${file.path}`} onClick={() => actions.onAct('stage', file.path)}>Stage</Button>}
    {status.staged && <Button size="sm" variant="ghost" disabled={busy} testId={`unstage-${file.path}`} onClick={() => actions.onAct('unstage', file.path)}>Unstage</Button>}
    <Button size="sm" variant="ghost" danger disabled={busy || !!discardBlocked} testId={`discard-${file.path}`} onClick={actions.onConfirmDiscard}>Discard</Button>
  </div>
}

/** The stage or unstage control for one hunk, or null when this file stages by file instead. */
export function hunkAction(file: FileChange, patch: string, actions: FileGitActions, i: number) {
  const kind = actions.hunkKind
  if (!kind || !actions.onActHunk || file.binary || file.old_path || (file.status !== 'modified' && file.status !== 'added')) return null
  const fragment = hunkPatch(patch, i)
  return <Button size="sm" variant="ghost" disabled={actions.busy || !fragment} testId={`${kind}-hunk-${file.path}-${i}`}
    label={`${kind === 'stage' ? 'Stage' : 'Unstage'} hunk ${i + 1} in ${file.path}`}
    onClick={() => fragment && actions.onActHunk!(kind, file.path, fragment, i)}>{kind === 'stage' ? 'Stage hunk' : 'Unstage hunk'}</Button>
}

/**
 * One row per hunk with its stage or unstage control (#109), for the native
 * unified body: its hunk header rows render inside the native diff element,
 * so no React control can sit on them. Each row names its hunk by number and
 * line range so it maps to the header below it. The split and word layouts,
 * and the parsed unified body while a pick is open, render their own headers
 * and carry the control there instead. Binary,
 * renamed, deleted and truncated patches stage by file, so they get no rows.
 */
export function HunkActionRows({ file, patch, actions }: { file: FileChange; patch: string; actions: FileGitActions }) {
  const t = useTheme()
  if (!actions.hunkKind || !actions.onActHunk || file.binary || file.old_path || (file.status !== 'modified' && file.status !== 'added')) return null
  const hunks = parseUnifiedDiff(patch)[0]?.hunks ?? []
  if (!hunks.length) return null
  return <div style={{ display: 'flex', flexDirection: 'column', paddingLeft: 10, paddingRight: 6, paddingTop: 2, paddingBottom: 2 }}>
    {hunks.map((hunk, i) => {
      const adds = hunk.lines.filter((line) => line.kind === 'add').length
      const dels = hunk.lines.filter((line) => line.kind === 'del').length
      const end = hunk.newStart + Math.max(0, hunk.newCount - 1)
      return <div key={i} style={{ display: 'flex', alignItems: 'center', gap: 4 }}>
        <Label size={12} color={t.textSecondary} style={{ flexGrow: 1 }}>{`Hunk ${i + 1} · Lines ${hunk.newStart}-${end} · +${adds} −${dels}`}</Label>
        {hunkAction(file, patch, actions, i)}
      </div>
    })}
  </div>
}

export const FileDiff = memo(function FileDiff({ listWidth, file, threadId, source, rootId, diffRange, open, onToggle, layout, patchOverride, match, query, actions }: { listWidth: number; file: FileChange; threadId: string; source: DiffSource; rootId?: string | null; diffRange?: { from: string; to: string } | null; open: boolean; onToggle: () => void; layout: DiffLayout; patchOverride?: string; match?: ReturnType<typeof findInPatch>; query: string; actions?: FileGitActions }) {
  const t = useTheme()
  const settings = useDiffSettings()
  const [patch, setPatch] = useState<string | null>(null)
  const [truncated, setTruncated] = useState(false)
  const [error, setError] = useState<unknown>(null)
  const [reload, setReload] = useState(0)
  useEffect(() => { setPatch(null); setTruncated(false) }, [source, file.path])
  useEffect(() => {
    if (!open || patch !== null || patchOverride !== undefined || file.binary) return
    let current = true
    setError(null)
    void callThread(threadId, 'threads.diff', { thread_id: threadId, source, path: file.path, include_patch: true, ...(source.kind === 'commit' && rootId ? { root_id: rootId } : {}) }).then((result) => {
      if (current) { setPatch(result.patch); setTruncated(!!result.patch_truncated) }
    }, (e) => { if (current) setError(e ?? new Error('Unknown failure')) })
    return () => { current = false }
  }, [open, patch, patchOverride, file.path, file.binary, threadId, reload, source, rootId])
  const rawPatch = patchOverride ?? patch
  // Rich Markdown (#302): a Markdown file opens as its rendered document,
  // Source keeps the patch and line comments. The display menu toggle turns
  // the preview off everywhere; per-file open state is untouched either way.
  const markdown = !file.binary && previewKind(file.path) === 'markdown'
  const [markdownView, setMarkdownView] = useState<'preview' | 'source'>('preview')
  const richMarkdown = markdown && settings.richMarkdown
  const showRichMarkdown = richMarkdown && markdownView === 'preview'
  const filtered = useMemo(() => rawPatch && settings.hideWhitespace ? hideWhitespaceOnly(rawPatch) : null, [rawPatch, settings.hideWhitespace])
  const shownPatch = filtered?.patch ?? rawPatch
  // Line comments (#105): a line click starts a draft (a second click while
  // the editor is open extends its range); the Comment button is the
  // keyboard start. A refreshed patch revalidates this file's queue.
  const [draft, setDraft] = useState<CommentDraft | null>(null)
  const sourceKey = diffSourceKey(source)
  useEffect(() => { if (rawPatch) revalidateDiffComments(threadId, file.path, sourceKey, rawPatch) }, [rawPatch, threadId, file.path, sourceKey])
  const pickLine = useCallback((side: 'new' | 'old', line: number) => {
    if (!line || line < 1) return
    setDraft((current) => current && current.side === side
      ? { ...current, endLine: line }
      : { path: file.path, side, startLine: line, endLine: line })
  }, [file.path])
  const startComment = () => {
    if (!rawPatch) return
    const first = firstChangedLine(rawPatch, file.path)
    if (first) setDraft({ path: file.path, side: first.side, startLine: first.line, endLine: first.line })
  }
  // Split and word layouts render React hunk headers, so the hunk control sits
  // on its header row there. An open pick renders the parsed unified rows, so
  // it does the same instead of repeating the hunk range in a labelled row
  // above the parsed header. The native unified body cannot, and keeps the
  // labelled rows above it. A whitespace-filtered patch renumbers hunks, so
  // it keeps the rows too, indexed against the raw patch that staging uses.
  const headerHunks = !!(actions && rawPatch && !truncated && !showRichMarkdown && !filtered && (layout === 'split' || settings.wordDiff || draft))
  // Line staging (#109) rides the same pick as a line comment: click a
  // line, click another to extend, then stage or unstage just those lines.
  // A whitespace-filtered patch renumbers lines, so it keeps hunk staging
  // only, the same reason its hunk rows stay indexed to the raw patch.
  const lineKind = actions?.hunkKind && actions.onActLines && !file.binary && !file.old_path && (file.status === 'modified' || file.status === 'added') ? actions.hunkKind : null
  const lineVerdict = draft && lineKind && rawPatch && !truncated && !filtered && !showRichMarkdown
    ? lineRangePatch(rawPatch, draft.side, draft.startLine, draft.endLine)
    : null
  return <div style={{ paddingLeft: 8, paddingRight: 8, paddingBottom: 6 }}>
    <div style={{ display: 'flex', flexDirection: 'column', borderWidth: 1, borderColor: t.border, borderRadius: 6, overflow: 'hidden' }}>
      <NativeDiffHeader file={{ ...file, oldPath: file.old_path }} open={open} onToggle={onToggle} testId={`dock-file-diff-${file.path}`} />
      {actions && <FileGitActionRow file={file} actions={actions} />}
      {open && <>
        {error != null && <div style={{ padding: 8 }}><ProblemRow {...problemProps(describe(error, { action: 'load this diff' }), { retry: () => setReload((n) => n + 1) }, `dock-diff-problem-${file.path}`)} /></div>}
        {match && match.count > 0 && <div style={{ display: 'flex', flexDirection: 'column', gap: 1, paddingLeft: 10, paddingRight: 10, paddingTop: 6 }}>
          <Label color={t.textTertiary} size={11}>{`${match.count} ${match.count === 1 ? 'match' : 'matches'} in this file`}</Label>
          {match.lines.slice(0, 5).map((line, i) => <Label key={i} color={t.textSecondary} size={11} truncate>{`${line.kind === 'add' ? '+' : line.kind === 'del' ? '−' : ' '} ${line.text.trim()}`}</Label>)}
        </div>}
        {richMarkdown && <div style={{ display: 'flex', alignItems: 'center', paddingLeft: 10, paddingRight: 10, paddingTop: 6 }}>
          <Segmented testId={`markdown-diff-view-${file.path}`} aria-label="Markdown diff view" size="sm" value={markdownView} onChange={(value) => setMarkdownView(value === 'source' ? 'source' : 'preview')} options={[{ value: 'preview', label: 'Preview' }, { value: 'source', label: 'Source' }]} />
        </div>}
        {actions && rawPatch && !truncated && !showRichMarkdown && !headerHunks && <HunkActionRows file={file} patch={rawPatch} actions={actions} />}
        {showRichMarkdown ? <MarkdownDiff threadId={threadId} file={file} from={diffRange?.from} to={diffRange?.to} /> : file.binary ? <BinaryDiff threadId={threadId} file={file} from={diffRange?.from} to={diffRange?.to} viewportWidth={listWidth - 18} /> : shownPatch === null || shownPatch === undefined ? error == null && <LoadingLines lines={4} testId={`dock-diff-loading-${file.path}`} /> : filtered?.whitespaceOnly ? <Label color={t.textSecondary} size={11} style={{ padding: 12 }}>Only whitespace changes in this file.</Label> : shownPatch ? layout === 'split' ? <SplitDiff patch={shownPatch} palette={settings.palette} query={query} wordDiff={settings.wordDiff} pick={draft} onLineClick={pickLine} hunkAction={headerHunks ? (i) => hunkAction(file, rawPatch!, actions!, i) : undefined} /> : <UnifiedDiff viewportWidth={listWidth - 18} t={t} path={file.path} patch={shownPatch} palette={settings.palette} wordDiff={settings.wordDiff} pick={draft} pickLine={pickLine} hunkAction={headerHunks ? (i) => hunkAction(file, rawPatch!, actions!, i) : undefined} /> : <Label color={t.textSecondary} size={11} style={{ padding: 12 }}>No text changes</Label>}
        {filtered && !filtered.whitespaceOnly && whitespaceHiddenLabel(filtered.hiddenHunks, filtered.hiddenLines) && <Label color={t.textSecondary} size={11} style={{ padding: 12 }}>{whitespaceHiddenLabel(filtered.hiddenHunks, filtered.hiddenLines)}</Label>}
        {truncated && <Label color={t.textSecondary} size={11} style={{ padding: 12 }}>This diff is too large to show in full. Open the file in your editor to see the remaining changes.</Label>}
        {!file.binary && rawPatch && <div style={{ display: 'flex', flexDirection: 'column', gap: 6, paddingLeft: 8, paddingRight: 8, paddingTop: 6, paddingBottom: 8 }}>
          <DiffCommentCards threadId={threadId} path={file.path} palette={settings.palette} />
          {draft
            ? <>
              {lineKind && lineVerdict && <div style={{ display: 'flex', alignItems: 'center', justifyContent: 'flex-end', gap: 6 }}>
                {!lineVerdict.ok && <Label color={t.textSecondary} size={11} style={{ flexGrow: 1 }}>{lineVerdict.reason}</Label>}
                <Button size="sm" variant="secondary" disabled={actions!.busy || !lineVerdict.ok} testId={`${lineKind}-lines-${file.path}`}
                  label={`${lineKind === 'stage' ? 'Stage' : 'Unstage'} the picked lines in ${file.path}`}
                  onClick={() => { if (lineVerdict.ok) void actions!.onActLines!(lineKind, file.path, lineVerdict.patch, lineVerdict.changed).then((done) => { if (done) setDraft(null) }) }}>{lineVerdict.ok ? `${lineKind === 'stage' ? 'Stage' : 'Unstage'} ${lineVerdict.changed} ${lineVerdict.changed === 1 ? 'line' : 'lines'}` : lineKind === 'stage' ? 'Stage lines' : 'Unstage lines'}</Button>
              </div>}
              <DiffCommentEditor threadId={threadId} source={sourceKey} patch={rawPatch} draft={draft} palette={settings.palette} onDraft={setDraft} onClose={() => setDraft(null)} />
            </>
            : showRichMarkdown ? null : <div style={{ display: 'flex', alignItems: 'center', gap: 6 }}>
              <Label color={t.textTertiary} size={11} style={{ flexGrow: 1 }}>{lineKind ? `Click lines to comment, or to ${lineKind} part of a hunk.` : 'Click a line to comment on it.'}</Label>
              <Button size="sm" variant="ghost" testId={`diff-comment-start-${file.path}`} label={`Comment on a line in ${file.path}`} onClick={startComment}>Comment</Button>
            </div>}
        </div>}
      </>}
    </div>
  </div>
})

function EnvironmentRow({ icon, label, trailing, detail, onClick, disabled, busy, testId }: { icon: string; label: string; trailing?: ReactNode; /** A caption under the label (which repositories get a pull request). */ detail?: string; onClick?: () => void; disabled?: boolean; busy?: boolean; testId?: string }) {
  const t = useTheme()
  const row = <div testId={testId} role={onClick ? 'button' : undefined} tabIndex={onClick && !disabled ? 0 : -1} onClick={disabled ? undefined : onClick} onKeyDown={e => { if (!disabled && (e.key === 'enter' || e.key === 'space')) onClick?.() }} style={{ display: 'flex', alignItems: 'center', gap: 8, minHeight: 28, paddingLeft: 8, paddingRight: 8, paddingTop: 4, paddingBottom: 4, borderRadius: 8, opacity: disabled && !busy ? 0.5 : 1, cursor: onClick && !disabled ? 'pointer' : 'default', hover: onClick && !disabled ? { backgroundColor: t.buttonSecondaryHover } : {} }}>
    {busy ? <div style={{ width: 16, height: 16, display: 'flex', alignItems: 'center', justifyContent: 'center' }}><Spinner size={12} /></div> : <Icon source={icon} size={16} color={t.text} />}
    <Label color={t.text} size={14} lineHeight={21} truncate style={{ flexGrow: 1 }}>{label}</Label>
    {typeof trailing === 'string' ? <Label color={t.textSecondary} size={14} lineHeight={21}>{trailing}</Label> : trailing ? <div style={{ display: 'flex', alignItems: 'center', gap: 6, flexShrink: 0 }}>{trailing}</div> : null}
  </div>
  if (!detail) return row
  return <div style={{ display: 'flex', flexDirection: 'column' }}>{row}<Label color={t.textTertiary} size={12} lineHeight={17} style={{ paddingLeft: 32, paddingRight: 8, paddingBottom: 4 }}>{detail}</Label></div>
}

/** A changed file in the dock: one click opens its diff as the preview tab, a double click keeps it. Where staging applies, Cmd or Ctrl-click and Ctrl+Space toggle the file in the selection, Shift-click, Shift+Space and Shift+arrows take the range, and plain arrows travel. */
const ChangeRow = memo(function ChangeRow({ file, threadId, repo, actions, selected, onSelect, onMove, rowRef }: { file: FileChange; threadId: string; /** Under a repository header: the folder is shown inside that repository. */ repo?: string; actions?: FileGitActions; selected?: boolean; onSelect?: (click: FileSelectionClick) => void; onMove?: (direction: 1 | -1, extend: boolean) => void; rowRef?: (element: PublicInstance | null) => void }) {
  const t = useTheme()
  const c = useControls()
  const { name, folder } = fileParts(file, repo ?? '')
  const kind = getFileIconName(file.path)
  const row = <div ref={rowRef} testId={`dock-change-${file.path}`} role="button" tabIndex={0} aria-pressed={onSelect ? !!selected : undefined}
    onClick={(e) => {
      const modifiers = (e as { modifiers?: { shift?: boolean; cmd?: boolean; ctrl?: boolean } }).modifiers
      if (onSelect && modifiers?.shift) { onSelect('range'); return }
      if (onSelect && (modifiers?.cmd || modifiers?.ctrl)) { onSelect('toggle'); return }
      onSelect?.('plain')
      openDockFile(threadId, `diff:${file.path}`, (e.clickCount ?? 1) < 2)
    }}
    onKeyDown={(e) => {
      const modifiers = (e as { modifiers?: { shift?: boolean; cmd?: boolean; ctrl?: boolean } }).modifiers
      if (onMove && (e.key === 'down' || e.key === 'up')) { e.preventDefault?.(); onMove(e.key === 'down' ? 1 : -1, !!modifiers?.shift); return }
      if (e.key !== 'enter' && e.key !== 'space') return
      if (onSelect && e.key === 'space' && (modifiers?.cmd || modifiers?.ctrl)) { e.preventDefault?.(); onSelect('toggle'); return }
      if (onSelect && modifiers?.shift) { e.preventDefault?.(); onSelect('range'); return }
      onSelect?.('plain')
      openDockFile(threadId, `diff:${file.path}`)
    }}
    style={{ display: 'flex', alignItems: 'center', gap: 8, height: 30, flexGrow: 1, marginLeft: 6, marginRight: 6, paddingLeft: 8, paddingRight: 8, borderRadius: 6, cursor: 'pointer', backgroundColor: selected ? c.primary.bg : 'transparent', focusVisible: focusVisibleOutline(c.focus, !!selected), hover: selected ? undefined : { backgroundColor: t.buttonSecondaryHover } }}>
    <Icon source={diffFileIcons[kind] ?? DOCK_ICONS.changes} size={14} color={fileIconColors[kind] ?? t.text} />
    <Label color={t.text} size={13} truncate style={{ flexShrink: 1 }}>{name}</Label>
    {folder && <Label color={t.textTertiary} size={12} truncate style={{ flexShrink: 2 }}>{folder}</Label>}
    {isGeneratedFile(file) && <Label color={t.textSecondary} size={10} style={{ borderRadius: 20, paddingLeft: 6, paddingRight: 6, backgroundColor: t.v('--color-background-elevated-secondary'), flexShrink: 0 }}>generated</Label>}
    <div style={{ flexGrow: 1 }} />
    {file.additions > 0 && <Label color={t.green} size={11}>{`+${file.additions}`}</Label>}
    {file.deletions > 0 && <Label color={t.red} size={11}>{`−${file.deletions}`}</Label>}
  </div>
  return <div style={{ display: 'flex', flexDirection: 'column' }}>
  {onSelect ? <Tip label="Select several: Cmd or Ctrl-click, Shift-click for a range. Keyboard: Ctrl+Space toggles, Shift+Space or Shift+arrows take a range." side="left">{row}</Tip> : row}
  {actions && <div style={{ marginLeft: 6, marginRight: 6 }}><FileGitActionRow file={file} actions={actions} /></div>}
  </div>
})
