import { activeEnvironment } from '../shell/environment.ts'
import { useNav } from '../nav/store.ts'
import { Fragment, useEffect, useLayoutEffect, useRef, useState, useSyncExternalStore, type ReactNode } from 'react'
import { motion } from '@gpuix/react'
import { GIT_PUSH_CANCEL_FEATURE, GIT_SWITCH_BRANCH_FEATURE, PROJECT_ROOTS_GIT_ACTIONS_FEATURE, PROJECT_ROOTS_GIT_FEATURE, PROJECT_ROOTS_PULL_REQUEST_FEATURE, type Diff, type GitStash, type GitStatus, type Thread } from '../../../../packages/koko-client/src/types.ts'
import { gitFolders } from './gitFolders.ts'
import { gitStatusRefreshes } from '../../../../packages/koko-client/src/gitStatusRefresh.ts'
import { gitStatusMissKey, gitStatusMisses } from '../../../../packages/koko-client/src/negativeCache.ts'
import type { ProblemView } from '../../../../packages/koko-client/src/problems.ts'
import { Icon } from '../icons.tsx'
import { N } from '../nav/glyphs.ts'
import { Menu, MenuItem, MenuLabel, MenuSeparator, Tip, navDialogOpen, navMenuOpen } from '../nav/overlay.tsx'
import { kitOverlayOpen } from '../kit/AlertDialog.tsx'
import { Button } from '../kit/Button.tsx'
import { Checkbox } from '../kit/Checkbox.tsx'
import { aheadLabel, beginGitWrite, commitSummary, defaultIncludeUnstaged, draftIsStale, fileCountLabel, gitWriteBlocker, gitWriteHold, gitWriteKey, hasRemote, pushCancelledNotice, pushRemote, stageablePaths, stagedFiles, stagingBlocker, stashAgeLabel, subscribeGitWrites, unstageablePaths, type GeneratedDraft } from './commitActions.ts'
import { TextArea } from '../kit/TextArea.tsx'
import { surfaceShadow } from '../composer/Menu.tsx'
import { frostBackdrop, frostFill, useGlass } from '../platform/glass.ts'
import { getState, onOpenEvent, requireThreadClient, threadClientOrNull, threadSyncKey, useApp, useThreadLive } from '../state.ts'
import type { KokoClient } from '../../../../packages/koko-client/src/client.ts'
import { openTab } from '../tabs/open.ts'
import { chooseTab, setDock, type DockTab } from '../dock/store.ts'
import { openWeb } from '../dock/Diff.tsx'
import { EditorAction } from './EditorAction.tsx'
import { addBrowser, addTerminal } from '../dock/documents.tsx'
import { forkTargetsOf } from '../fork/targets.ts'
import { showDialog } from '../dialogs/store.ts'
import { remoteWebUrl } from '../groups/model.ts'
import { useAgentBrowser } from '../agentBrowser/store.ts'
import { dockPanels } from '../dock/Dock.tsx'
import { BranchChoices, Repositories } from './Repositories.tsx'
import { toast } from '../shell/toasts.tsx'
import { errorMessage } from '../../../../packages/koko-client/src/problem.ts'
import { ProblemRow } from '../kit/Problem.tsx'
import { describe } from '../problems/describe.ts'
import { problemProps } from '../problems/props.ts'
import { toastProblem } from '../problems/toast.ts'
import { autoFollowPull } from '../pulls/follow.ts'
import { Label, REDUCED_MOTION, useTheme } from '../ui.tsx'
import { copyText } from '../transcript/store.ts'
import { environmentMotion, useEnvironmentPanel, useEnvironmentDock, openEnvironmentPanel, closeEnvironmentPanel, finishEnvironmentClose, restoreEnvironmentPanel } from './store.ts'
import { usePanelDurationMs } from '../motion/panelDuration.ts'
import { ThreadNote } from './ThreadNote.tsx'
import { PinnedMessages } from './PinnedMessages.tsx'
import { IconButton } from '../kit/IconButton.tsx'
import { commitDetail, includedMembers, isGroupThread, repoBadge } from '../../../../packages/koko-client/src/groups.ts'
import { GroupEnvironmentRows, groupDirty } from '../dock/GroupDiff.tsx'
import { openQuietly, osLabels, revealQuietly } from '../platform/os.ts'
import { DOCK_ICONS } from '../dock/icons.ts'
import { machineNameOf } from '../problems/describe.ts'
import { terminalHereState } from './terminalHere.ts'

import { DetailRow, EmptyDetail, DetailVisibility } from './detailParts.tsx'
import { DetailSettings, ReorderSections, useDetailLayout } from './DetailSettings.tsx'
import { checkoutLabel, type Section } from './detailLayout.ts'
import { LineageDetails, SideChatDetails } from './Relations.tsx'
import { ContextDetails, MachineLoadDetails, UsageDetails } from './Telemetry.tsx'
import { ScriptsDetails, ServersDetails, AutomationDetails } from './Tools.tsx'
import { TasksDetails, LinkedDetails } from './Work.tsx'
import { A } from '../motion/actionGlyphs.ts'

export function EnvironmentTrigger({ threadId }: { threadId: string }) {
  const keyed = useRef(false)
  const machine = useApp(s => s.selectedMachineId)
  const panel = useEnvironmentPanel()
  const open = panel?.threadId === threadId && !panel.leaving
  const toggle = (keyboard = false) => {
    if (open) return closeEnvironmentPanel()
    openEnvironmentPanel(threadId, keyboard, threadSyncKey(threadId, machine))
  }
  return <Tip label="Thread details" side="bottom"><IconButton testId="environment-toggle" label="Thread details" icon={A.threadDetails} active={open}
    onClick={() => { const keyboard = keyed.current; keyed.current = false; toggle(keyboard) }} onKeyboard={() => { keyed.current = true }} /></Tip>
}

/** Keep deferred layers out of the title bar's cached island, which cannot replay their hit bounds. */
export function EnvironmentOverlay() {
  const t = useTheme()
  const g = useGlass()
  const panel = useEnvironmentPanel()
  const dock = useEnvironmentDock()
  const selected = useApp((s) => s.selectedId)
  const visible = useNav((s) => s.page === 'home' && !s.settingsOpen)
  const panelMs = usePanelDurationMs()
  const machine = useApp(s => s.selectedMachineId)
  const scope = visible && selected ? threadSyncKey(selected, machine) : ''
  useLayoutEffect(() => restoreEnvironmentPanel(visible ? selected : null, scope), [selected, visible, scope])
  if (!panel || panel.scope !== scope || !dock) return null
  const { threadId, leaving, keyboard } = panel
  const width = Math.min(288, Math.max(0, dock.width - 24))
  const height = Math.max(0, dock.height - 24)
  return <motion.div
    initial={keyboard || REDUCED_MOTION || panelMs === 0 ? false : { opacity: 0, translateX: 288 }}
    animate={{ opacity: leaving ? 0 : 1, translateX: leaving && !REDUCED_MOTION && !keyboard && panelMs !== 0 ? 288 : 0 }}
    transition={REDUCED_MOTION || keyboard || panelMs === 0 ? { duration: 0 } : environmentMotion()}
    onMotionComplete={() => { if (leaving) finishEnvironmentClose(panel.generation) }}
    style={{ position: 'absolute', left: dock.x + dock.width - width - 12, top: dock.y + 12, pointerEvents: leaving ? 'none' : 'auto' }}>
    <div testId="environment-panel"
      backdrop={frostBackdrop(g, 'menus', 16)}
      style={{ display: 'flex', flexDirection: 'column', width, maxHeight: height, padding: 6, borderRadius: 12, borderWidth: 1, borderColor: g.on ? g.frostRim : t.borderLight, backgroundColor: frostFill(g, 'menus', t.popover, 'frostStacked'), ...(g.on ? {} : { boxShadow: surfaceShadow(t) }), pointerEvents: leaving ? 'none' : 'auto' }}>
      <EnvironmentPanel key={scope} threadId={threadId} scope={scope} height={height} autoFocus={!panel.restored} />
    </div>
  </motion.div>
}

/** The words for a failed read of the branch. A "not found" that names nothing is a guess, so it says only what to do; a machine that is away says so. */
function branchProblem(error: unknown): ProblemView {
  const view = describe(error, { action: 'load this branch', goal: 'see this branch' })
  return view.kind === 'not_found' && !view.subject ? { ...view, body: 'Try again. If it keeps failing, show details and report it.', action: { id: 'retry', label: 'Try again' } } : view
}

const standalone: Partial<Record<Section, true>> = {
  environment: true, worktree: true, editor: true, scripts: true, branch: true, repository: true, changes: true, gitActions: true, pullRequest: true,
}

function EnvironmentPanel({ threadId, scope, height, autoFocus }: { threadId: string; scope: string; height: number; autoFocus: boolean }) {
  const t = useTheme()
  const machineId = useApp(s => s.selectedMachineId)
  const agentBrowser = useAgentBrowser(threadId, machineId)
  const thread = useApp(s => s.open.thread?.id === threadId ? s.open.thread : s.threads.find(th => th.id === threadId && th.machineId === machineId))
  const layout = useDetailLayout(scope)
  const { hidden } = layout
  const environmentHeader = !!thread && !layout.sorting && layout.order.find(id => !hidden[id]) === 'environment'
  const bodyHeight = Math.max(0, height - 46)
  const live = useThreadLive(threadId, machineId)
  const needsGit = !hidden.branch || !hidden.changes || !hidden.gitActions || !hidden.repository || !hidden.pullRequest || !hidden.links
  const [git, setGit] = useState<GitStatus | null>(null)
  const [diff, setDiff] = useState<Diff | null>(null)
  const [error, setError] = useState<unknown>(null)
  const [busy, setBusy] = useState<'commit' | 'push' | 'pr' | 'terminal' | 'git' | null>(null)
  const [cancellingPush, setCancellingPush] = useState(false)
  const [stashes, setStashes] = useState<GitStash[]>([])
  const [stashing, setStashing] = useState(false)
  const [stashMessage, setStashMessage] = useState('')
  const [stashUntracked, setStashUntracked] = useState(false)
  const [showingStashes, setShowingStashes] = useState(false)
  const [confirmingDrop, setConfirmingDrop] = useState<string | null>(null)
  const [committing, setCommitting] = useState(false)
  const [confirmingForce, setConfirmingForce] = useState(false)
  const [includeUnstaged, setIncludeUnstaged] = useState(true)
  const [drafting, setDrafting] = useState(false)
  const [message, setMessage] = useState('')
  const messageRef = useRef('')
  const editMessage = (next: string) => { messageRef.current = next; setMessage(next) }
  // The generated draft on show and the set it describes, so picking a
  // different set never leaves a message describing the old one (#109).
  const generatedDraft = useRef<GeneratedDraft | null>(null)
  const draftToken = useRef(0)
  const commitGroup = useRef(false)
  const [reload, setReload] = useState(0)
  const refresh = () => setReload((n) => n + 1)
  // Git can act on one of the chat's additional Git folders instead of its main checkout (#997).
  const [rootId, setRootId] = useState<string | null>(null)
  const folders = gitFolders(thread, !!threadClientOrNull(threadId, machineId)?.info?.features?.includes(PROJECT_ROOTS_GIT_FEATURE))
  const folder = folders.find(f => f.root_id === rootId) ?? null
  const scoped = folder ? { root_id: folder.root_id } : {}
  // Branch switching and stashes only follow Git acts on when the daemon scopes them to a folder.
  // An older daemon would ignore root_id there and act on the main checkout, so they stay hidden.
  const folderGitActions = !folder || !!threadClientOrNull(threadId, machineId)?.info?.features?.includes(PROJECT_ROOTS_GIT_ACTIONS_FEATURE)
  const writeKey = gitWriteKey(threadId, folder?.root_id)
  const writeHold = useSyncExternalStore(subscribeGitWrites, () => gitWriteHold(writeKey))
  useEffect(() => { setRootId(null) }, [threadId, machineId])
  useEffect(() => { setStashing(false); setShowingStashes(false); setConfirmingDrop(null) }, [folder?.root_id])
  // The thread may live on another machine than this one: its git status, diff and commits are that machine's.
  const [loading, setLoading] = useState(false)
  useEffect(() => {
    if (!needsGit) return
    setError(null)
    let client: KokoClient
    try { client = requireThreadClient(threadId, machineId) } catch (e) { setGit(null); setDiff(null); setLoading(false); setError(e); return }
    setLoading(true)
    // Overlapping refreshes commit by latest success, not latest start (#1072):
    // a refresh that succeeds still lands when a newer one failed or is still
    // pending, instead of being discarded for having been superseded.
    const key = `environment:${machineId ?? ''}:${threadId}:${folder?.root_id ?? ''}`
    const unsubscribe = gitStatusRefreshes.subscribe<{ git: GitStatus; diff: Diff | null; error: unknown }>(key, (snapshot) => {
      setLoading(false)
      setGit(snapshot.git)
      setDiff(snapshot.diff)
      setError(snapshot.error ?? null)
    })
    void gitStatusRefreshes.refresh(key, async () => {
      // A new thread has no checkpoint yet. Its diff failure must not hide valid
      // repository information (branch, remotes and working-tree status).
      // A folder's changes are not in the thread's checkpoints: its status alone describes it.
      const changesOf = folder ? Promise.reject(new Error('thread has no checkpoints yet')) : client.call('threads.diff', { thread_id: threadId, include_patch: false })
      const [status, changes] = await Promise.allSettled([gitStatusMisses.read(
        // A deleted working folder answers the same until it is restored (#479): remembered for a short window.
        activeEnvironment().id,
        gitStatusMissKey(machineId ?? 'local', threadId, folder?.root_id),
        () => client.call('git.status', { thread_id: threadId, ...scoped }),
      ), changesOf])
      // One cause usually fails both calls (Git missing, the machine away): the
      // status failure is the one to explain, and the refresh commits nothing,
      // so an earlier refresh still in flight can land after it.
      if (status.status === 'rejected') throw status.reason ?? new Error('Unknown failure')
      const diffError = changes.status === 'rejected' && !errorMessage(changes.reason).includes('thread has no checkpoints yet') ? changes.reason ?? new Error('Unknown failure') : null
      return { git: status.value, diff: changes.status === 'fulfilled' ? changes.value : null, error: diffError }
    }, () => {}).then((result) => {
      // A failed refresh keeps the last committed status on screen; it only
      // explains itself when no newer refresh has already landed.
      if ('error' in result && gitStatusRefreshes.committedSequence(key) < result.sequence && threadClientOrNull(threadId, machineId) === client) {
        setLoading(false)
        setError(result.error ?? new Error('Unknown failure'))
      }
    })
    return unsubscribe
  }, [threadId, machineId, reload, live, needsGit, folder?.root_id])
  useEffect(() => onOpenEvent((e) => { if (e.thread_id === threadId && (e.kind === 'turn_completed' || e.kind === 'turn_failed')) refresh() }), [threadId])
  useEffect(() => {
    // Stashes only show inside the Git actions row, so a hidden row runs no `git stash list`.
    if (hidden.gitActions || !needsGit || !git?.is_git || git.repos?.length || !folderGitActions) { setStashes([]); return }
    let cancelled = false
    try {
      void requireThreadClient(threadId, machineId).call('git.stash_list', { thread_id: threadId, ...scoped })
        .then(result => { if (!cancelled) setStashes(result.stashes) }, () => { if (!cancelled) setStashes([]) })
    } catch { setStashes([]) }
    return () => { cancelled = true }
  }, [threadId, machineId, reload, needsGit, hidden.gitActions, git?.is_git, git?.repos?.length, git?.dirty_files, folder?.root_id, folderGitActions])
  const dock = (tab: DockTab) => { chooseTab(threadId, tab); setDock(threadId, { open: true }) }
  const running = useRef(false)
  const run = async (kind: 'commit' | 'commitPush' | 'push' | 'forcePush' | 'pr' | 'terminal', command?: string[], draft = false) => {
    if (running.current) return
    const endWrite = kind === 'commit' || kind === 'commitPush' ? beginGitWrite(writeKey, 'Commit')
      : kind === 'push' ? beginGitWrite(writeKey, 'Push')
      : kind === 'forcePush' ? beginGitWrite(writeKey, 'Force push') : null
    if ((kind === 'commit' || kind === 'commitPush' || kind === 'push' || kind === 'forcePush') && !endWrite) return
    running.current = true
    setBusy(kind === 'commitPush' ? 'commit' : kind === 'forcePush' ? 'push' : kind)
    try {
      const client = requireThreadClient(threadId, machineId)
      const current = () => threadClientOrNull(threadId, machineId) === client
      if (kind === 'commit' || kind === 'commitPush') {
        // The edited message is committed exactly; blank generates one.
        const result = await client.call('git.commit', { thread_id: threadId, ...scoped, message: message.trim() ? message : undefined, include_unstaged: stagedFiles(git, !!thread && isGroupThread(thread)) === 0 ? true : includeUnstaged })
        if (!current()) return
        setCommitting(false)
        generatedDraft.current = null
        editMessage('')
        if (kind === 'commit') {
          const ahead = aheadLabel(result.ahead ?? 0)
          toast('Committed', { description: ahead ? `${result.message} · ${ahead}` : result.message })
        } else {
          // A failed or cancelled push leaves the commit in place, ahead
          // of the remote. The row turns into the push state, with Cancel,
          // for this half.
          setBusy('push')
          try {
            const pushed = await client.call('git.push', { thread_id: threadId, ...scoped })
            if (!current()) return
            if (pushed.cancelled) { const notice = pushCancelledNotice(true); toast(notice.title, { description: notice.description }) }
            else toast('Committed and pushed', { description: `${result.message} · ${pushed.branch} → ${pushed.remote}` })
          } catch (e) {
            toastProblem(e, { action: 'push the commit', projectId: thread?.project_id })
          }
        }
      } else if (kind === 'push' || kind === 'forcePush') {
        const result = await client.call('git.push', kind === 'forcePush'
          ? { thread_id: threadId, ...scoped, force: true, confirm_branch: git?.branch ?? undefined, confirm_remote: pushRemote(git) }
          : { thread_id: threadId, ...scoped })
        if (!current()) return
        setConfirmingForce(false)
        if (result.cancelled) { const notice = pushCancelledNotice(false); toast(notice.title, { description: notice.description }) }
        else toast(kind === 'forcePush' ? 'Force pushed' : 'Pushed', { description: `${result.branch} → ${result.remote}` })
      } else if (kind === 'pr') {
        const result = await client.call('github.pr.create', { thread_id: threadId, ...scoped, draft })
        if (thread) autoFollowPull(thread.project_id, result)
        if (!current()) return
        toast('Pull request opened', { description: result.title, action: { label: 'Open', onClick: () => openWeb(result.url) } })
      } else {
        const info = await client.call('terminals.create', { thread_id: threadId, ...scoped, cols: 100, rows: 24, command })
        if (!current() || getState().selectedId !== threadId || getState().selectedMachineId !== machineId) return
        closeEnvironmentPanel()
        openTab(threadId, { kind: 'terminal', id: info.id, machineId })
        return
      }
      refresh()
    } catch (e) {
      toastProblem(e, { action: kind === 'commit' || kind === 'commitPush' ? 'commit' : kind === 'push' || kind === 'forcePush' ? 'push' : kind === 'pr' ? 'create the pull request' : 'open a terminal', projectId: thread?.project_id })
    } finally { endWrite?.(); running.current = false; setBusy(null); setCancellingPush(false) }
  }
  // Stop the push the row started. The push call itself answers cancelled
  // and run() reports it; this only asks, and a push that already finished
  // keeps its own result.
  const cancelPush = async () => {
    if (cancellingPush) return
    setCancellingPush(true)
    try {
      await requireThreadClient(threadId, machineId).call('git.push_cancel', { thread_id: threadId, ...scoped })
    } catch (e) {
      setCancellingPush(false)
      toastProblem(e, { action: 'cancel the push', projectId: thread?.project_id })
    }
  }
  // Stage/unstage-all and stash actions (#109): one write at a time, disabled
  // while any git write runs, and the panel refreshes from the reply.
  const runGitAction = async (action: () => Promise<GitStatus>, done: string, verb: string, label: string) => {
    if (running.current) return
    const endWrite = beginGitWrite(writeKey, label)
    if (!endWrite) return
    running.current = true
    setBusy('git')
    try {
      const status = await action()
      setGit(status)
      setStashing(false)
      setStashMessage('')
      setConfirmingDrop(null)
      toast(done)
      refresh()
    } catch (e) {
      toastProblem(e, { action: verb, projectId: thread?.project_id })
      refresh()
    } finally { endWrite(); running.current = false; setBusy(null) }
  }
  const gitCall = () => requireThreadClient(threadId, machineId)
  // Opening the form prefills the generated draft, editable before committing.
  // A group keeps blank: each member generates its own message.
  const generateDraft = (includeUnstaged: boolean) => {
    const token = ++draftToken.current
    setDrafting(true)
    void requireThreadClient(threadId, machineId).call('git.commit_draft', { thread_id: threadId, include_unstaged: includeUnstaged, ...scoped })
      .then(result => {
        // A set picked while this generated wins: its draft, not this one,
        // describes what will commit. Edited text is never overwritten.
        if (token !== draftToken.current || !result.message) return
        if (messageRef.current.trim() && messageRef.current !== generatedDraft.current?.message) return
        generatedDraft.current = { message: result.message, includeUnstaged }
        editMessage(result.message)
      })
      .catch(() => { /* blank still generates at commit time */ })
      .finally(() => { if (token === draftToken.current) setDrafting(false) })
  }
  const openCommit = (group: boolean) => {
    commitGroup.current = group
    const includeUnstaged = defaultIncludeUnstaged(stagedFiles(git, group))
    setIncludeUnstaged(includeUnstaged)
    setCommitting(true)
    setConfirmingForce(false)
    if (group || drafting) return
    if (!messageRef.current.trim() || draftIsStale(generatedDraft.current, messageRef.current, includeUnstaged)) generateDraft(includeUnstaged)
  }
  // Picking the other set regenerates an untouched draft for that set. A
  // message the person edited stays exactly as written.
  const pickIncludeUnstaged = (next: boolean) => {
    setIncludeUnstaged(next)
    if (!commitGroup.current && (!messageRef.current.trim() || draftIsStale(generatedDraft.current, messageRef.current, next))) {
      if (draftIsStale(generatedDraft.current, messageRef.current, next)) editMessage('')
      generateDraft(next)
    } else {
      draftToken.current++
      setDrafting(false)
    }
  }
  const escape = () => {
    if (navMenuOpen() || navDialogOpen() || kitOverlayOpen()) return
    if (confirmingForce) setConfirmingForce(false)
    else if (committing) setCommitting(false)
    else if (layout.sorting) layout.setSorting(false)
    else closeEnvironmentPanel()
  }
  const environmentRow = (thread: Thread) => {
    const local = activeEnvironment().local && !machineId
    const cwd = thread.worktree?.path || thread.cwd
    const machine = machineNameOf(machineId) ?? (machineId ? 'Remote' : activeEnvironment().name)
    const here = terminalHereState({ worktreePath: thread.worktree?.path ?? null, live, machineName: machine })
    const canMove = !thread.subagent && forkTargetsOf({ ...thread, machineId }).length > 0
    return <div style={{ display: 'flex', alignItems: 'center', minWidth: 0, flexGrow: 1 }}>
        <Menu testId="environment-running" rootStyle={{ flexGrow: 1, minWidth: 0 }} width={272} trigger={() => <DetailRow decorative icon={N.laptop} label={machine}
          iconBadge={hidden.worktree ? { icon: thread.worktree ? N.worktree : N.folder, label: thread.worktree ? 'Worktree' : 'Local checkout', testId: 'environment-checkout-badge' } : undefined} />}>
          <MenuLabel>Running in</MenuLabel>
          <MenuItem id="cwd" label={cwd} icon={N.copy} description="Copy full path" onSelect={() => copyText(cwd)} />
          {thread.worktree && <MenuItem id="terminal" testId="environment-terminal-here" label="Open terminal here" description={here.enabled ? undefined : here.reason} icon={DOCK_ICONS.terminal} disabled={!here.enabled || !!busy} onSelect={() => void run('terminal')} />}
          <MenuSeparator />
          {!thread.subagent && <MenuItem id="fork" icon={A.forkThreadEnv} label="Fork thread…" onSelect={() => showDialog({ kind: 'fork-turn', threadId })} />}
          {canMove && <MenuItem id="fork-machine" icon={N.laptop} label="Fork to another machine…" onSelect={() => showDialog({ kind: 'fork', threadId, machineId })} />}
          {canMove && !thread.moved && <MenuItem id="move" icon={N.handoff} label="Continue on another machine…" onSelect={() => showDialog({ kind: 'move', threadId, machineId })} />}
          {thread.worktree && !thread.subagent && <MenuItem id="remove" destructive icon={A.removeWorktree} label="Remove worktree…" onSelect={() => showDialog({ kind: 'worktree', threadId, machineId })} />}
        </Menu>
        <Menu testId="environment-folder" width={204} align="end" trigger={() => <Tip side="left" size={24} label="Workspace folder"><IconButton label="Workspace folder" size="sm" icon={N.folder} /></Tip>}>
          {local && <MenuItem id="reveal" icon={N.folder} label={osLabels().reveal} onSelect={() => revealQuietly(cwd)} />}
          {local && <MenuItem id="open" icon={A.openFolderEnv} label="Open folder" onSelect={() => openQuietly(cwd)} />}
          <MenuItem id="copy" icon={A.copyPath} label="Copy path" onSelect={() => copyText(cwd)} />
        </Menu>
    </div>
  }
  const worktreeRow = (thread: Thread) => {
    const local = activeEnvironment().local && !machineId
    const cwd = thread.worktree?.path || thread.cwd
    const machine = machineNameOf(machineId) ?? (machineId ? 'Remote' : activeEnvironment().name)
    const here = terminalHereState({ worktreePath: thread.worktree?.path ?? null, live, machineName: machine })
    return <Menu testId="environment-checkout" width={272} trigger={() => <DetailRow decorative icon={thread.worktree ? N.worktree : N.folder}
      label={checkoutLabel(thread.worktree?.path)} trailing={thread.worktree && <Label size={11} color={t.textSecondary}>Worktree</Label>} />}>
      <MenuLabel>{thread.worktree ? 'Worktree' : 'Local checkout'}</MenuLabel>
      <MenuItem id="cwd" label={cwd} icon={N.copy} description="Copy full path" onSelect={() => copyText(cwd)} />
      {thread.worktree && <MenuItem id="terminal" testId="environment-checkout-terminal" label="Open terminal here" description={here.enabled ? undefined : here.reason} icon={DOCK_ICONS.terminal} disabled={!here.enabled || !!busy} onSelect={() => void run('terminal')} />}
      {local && <MenuItem id="reveal" icon={N.folder} label={osLabels().reveal} onSelect={() => revealQuietly(cwd)} />}
      {local && <MenuItem id="open" icon={A.openFolderEnv} label="Open folder" onSelect={() => openQuietly(cwd)} />}
      {thread.worktree && !thread.subagent && <><MenuSeparator /><MenuItem id="remove" destructive icon={A.removeWorktree} label="Remove worktree…" onSelect={() => showDialog({ kind: 'worktree', threadId, machineId })} /></>}
    </Menu>
  }
  const renderBlocks = (thread: Thread) => {
    const props = { thread, scope, machineId }
    const cwd = thread.worktree?.path || thread.cwd
    const local = activeEnvironment().local && !machineId
    const group = isGroupThread(thread)
    const count = group ? includedMembers(thread.members).length : 0
    const dirty = group ? groupDirty(thread, diff, git) : { files: git?.dirty_files ?? 0, repos: 1 }
    const branch = (group ? thread.worktree?.branch : null) ?? git?.branch
    const web = remoteWebUrl(git?.remote_url)
    const pr = git?.pull_request
    const canWrite = live && !busy && !thread.subagent && !thread.moved && !thread.read_only && thread.status !== 'archived' && folder?.access !== 'read_only'
    const blocker = gitWriteBlocker(git, thread.status, group)
    const staged = stagedFiles(git, group)
    const stageBlock = stagingBlocker(git, thread.status, false)
    const stashBlock = stagingBlocker(git, thread.status, true)
    const summary = commitSummary(git, group, staged === 0 ? true : includeUnstaged, dirty.files)
    const remote = hasRemote(git, group)
    const diverged = !group && (git?.behind ?? 0) > 0
    const runGit = (args: string[]) => void run('terminal', ['git', ...args])
    const chevron = <Icon source={N.chevronDown} size={12} color={t.textSecondary} />
    const hint = (text: string) => <Label color={t.textSecondary} size={12} truncate style={{ maxWidth: 128 }}>{text}</Label>
    const groupRows = (section: 'repository' | 'pullRequest') => git?.repos?.some(repo => repo.included && repo.is_git) && <GroupEnvironmentRows section={section} thread={thread} machineId={machineId} diff={diff} git={git} onChanged={refresh}
      divider={null} title={text => <Label color={t.textSecondary} size={12} weight={600} style={{ padding: 6 }}>{text}</Label>}
      row={({ key, busy, ...row }) => <DetailRow key={key} {...row} spinning={busy} />} />
    const changes = diff?.files.length ?? 0
    const blocks: Record<Section, ReactNode> = {
      environment: !environmentHeader && !hidden.environment && environmentRow(thread),
      worktree: worktreeRow(thread),
      editor: <EditorAction local={local} machineId={machineId} cwd={cwd} onExplorer={() => dock('explorer')} />,
      branch: (folders.length > 0 || git?.is_git) && <>{folders.length > 0 && <Menu testId="environment-git-folder" width={260} trigger={() => <DetailRow decorative icon={folder ? N.folder : N.repo} label={folder ? folder.alias : 'Main folder'}
        trailing={<>{folder && hint(folder.access === 'read_only' ? 'Read only' : folder.worktree ? 'Own worktree' : 'Shared checkout')}{chevron}</>} />}>
        <MenuLabel>Git acts on</MenuLabel>
        <MenuItem id="main" icon={A.mainFolder} motion="mainFolder" label="Main folder" description={rootId ? undefined : 'Selected'} onSelect={() => setRootId(null)} />
        {folders.map(f => <MenuItem key={f.root_id} id={`folder-${f.root_id}`} icon={A.foldersPicker} motion="foldersPicker" label={f.alias} description={f.root_id === rootId ? 'Selected' : f.effective_path} onSelect={() => setRootId(f.root_id)} />)}
      </Menu>}
      {git?.is_git && <Menu testId="environment-branch" width={260} panel={{ maxHeight: Math.min(352, height), overflow: 'scroll' }} trigger={() => <DetailRow decorative icon={N.branch} label={branch ?? 'Detached HEAD'}
        trailing={<>{group ? hint(repoBadge(count)) : (git.ahead > 0 || git.behind > 0) && hint(`↑${git.ahead}  ↓${git.behind}`)}{chevron}</>} />}>
        <MenuLabel>{git.upstream ? `Tracks ${git.upstream}` : 'Current branch'}</MenuLabel>
        {branch && <MenuItem id="copy" icon={A.copyBranchName} label="Copy branch name" description={branch} onSelect={() => copyText(branch)} />}
        {web && <MenuItem id="remote" icon={A.openRepositoryEnv} label="Open repository" onSelect={() => openWeb(web)} />}
        {!thread.subagent && <MenuItem id="fork" icon={A.forkWorktreeEnv} label="Fork to a worktree…" onSelect={() => showDialog({ kind: 'fork-turn', threadId })} />}
        <MenuItem id="history" icon={A.showCommitHistory} label="Show commit history" disabled={!!busy || group} onSelect={() => void run('terminal', ['git', 'log', '--oneline', '--decorate', '-50'])} />
        {!group && !thread.subagent && folderGitActions && (folder ? !folder.worktree : !thread.worktree) && <BranchChoices {...props} rootId={folder?.root_id} unsupported={!threadClientOrNull(threadId, machineId)?.info?.features?.includes(GIT_SWITCH_BRANCH_FEATURE)}
          writable={canWrite && !dirty.files && thread.status === 'idle' && !!threadClientOrNull(threadId, machineId)?.info?.features?.includes(GIT_SWITCH_BRANCH_FEATURE)}
          onSwitch={(branch, create) => void runGitAction(() => gitCall().call('git.switch_branch', { thread_id: threadId, ...scoped, branch, create }), create ? `Created ${branch}` : `Switched to ${branch}`, 'switch branch', 'Switch branch')} />}
      </Menu>}</>,
      repository: group ? groupRows('repository') : <Repositories {...props} showEmpty={hidden.repository === false} web={web} runGit={runGit} writable={canWrite} />,
      changes: git?.is_git && (changes > 0 || dirty.files > 0 || hidden.changes === false) && <DetailRow testId="environment-changes" icon={DOCK_ICONS.changes} label="Changes" onClick={() => dock('changes')}
        trailing={changes ? <><Label color={t.green} size={12}>{`+${diff!.files.reduce((n, f) => n + f.additions, 0)}`}</Label><Label color={t.red} size={12}>{`−${diff!.files.reduce((n, f) => n + f.deletions, 0)}`}</Label></> : hint(dirty.files ? `${dirty.files} modified` : 'Clean')} />,
      gitActions: git?.is_git ? <>
        {busy === 'push' && threadClientOrNull(threadId, machineId)?.info?.features?.includes(GIT_PUSH_CANCEL_FEATURE)
          ? <DetailRow icon={DOCK_ICONS.commit} spinning label={group || !git.remote_url ? 'Git actions' : 'Commit, push & PR'}
              trailing={<Button testId="environment-push-cancel" size="sm" variant="ghost" disabled={cancellingPush} onClick={() => void cancelPush()}>Cancel</Button>} />
          : <Menu testId="environment-commit" width={235} trigger={() => <DetailRow decorative icon={DOCK_ICONS.commit} spinning={busy === 'commit' || busy === 'push' || busy === 'pr'} label={group || !git.remote_url ? 'Git actions' : 'Commit, push & PR'} trailing={<>{group && dirty.files > 0 && hint(commitDetail(dirty.files, dirty.repos))}{chevron}</>} />}>
          <MenuItem id="commit" icon={DOCK_ICONS.commit} label="Commit…" description={blocker ?? writeHold ?? (dirty.files ? undefined : 'Nothing to commit')} disabled={!canWrite || !dirty.files || !!blocker || !!writeHold} onSelect={() => openCommit(group)} />
          <MenuItem id="push" icon={A.pushCommits} label="Push" description={blocker ?? writeHold ?? (!remote ? 'No remote to push to' : diverged ? `${pushRemote(git)}/${branch} has commits this branch does not; pushing will be rejected` : git.ahead > 0 ? `↑${git.ahead} to ${pushRemote(git)}/${branch ?? ''}` : undefined)} disabled={!canWrite || !remote || !!blocker || !!writeHold} onSelect={() => void run('push')} />
          {diverged && branch && <MenuItem id="force-push" icon={A.forcePush} label="Force push…" description={`Overwrite ${branch} on ${pushRemote(git)}`} disabled={!canWrite || !!blocker || !!writeHold} onSelect={() => { setConfirmingForce(true); setCommitting(false) }} />}
          {!group && <>
            <MenuItem id="interactive" icon={N.file} label="Choose files and commit…" description="Opens Git in the terminal" disabled={!canWrite || !dirty.files || !!blocker} onSelect={() => runGit(['commit', '--interactive'])} />
            <MenuSeparator />
            <MenuItem id="stage-all" label="Stage all" description={writeHold ?? stageBlock ?? (stageablePaths(git.files).length ? fileCountLabel(stageablePaths(git.files).length) : 'Nothing unstaged')} disabled={!canWrite || !!writeHold || !!stageBlock || !stageablePaths(git.files).length} onSelect={() => void runGitAction(() => gitCall().call('git.stage', { thread_id: threadId, ...scoped, paths: stageablePaths(git.files) }), 'Staged all changes', 'stage all changes', 'Stage all')} />
            <MenuItem id="unstage-all" label="Unstage all" description={writeHold ?? stageBlock ?? (unstageablePaths(git.files).length ? fileCountLabel(unstageablePaths(git.files).length) : 'Nothing staged')} disabled={!canWrite || !!writeHold || !!stageBlock || !unstageablePaths(git.files).length} onSelect={() => void runGitAction(() => gitCall().call('git.unstage', { thread_id: threadId, ...scoped, paths: unstageablePaths(git.files) }), 'Unstaged all changes', 'unstage all changes', 'Unstage all')} />
            {folderGitActions && <><MenuItem id="stash" label="Stash changes…" description={writeHold ?? stashBlock ?? (dirty.files ? undefined : 'Nothing to stash')} disabled={!canWrite || !!writeHold || !!stashBlock || !dirty.files} onSelect={() => { setStashing(true); setShowingStashes(false); setCommitting(false) }} />
            <MenuItem id="stashes" label={`Stashes${stashes.length ? ` (${stashes.length})` : ''}`} description={stashes.length ? undefined : 'No stashes'} disabled={!stashes.length} onSelect={() => { setShowingStashes(true); setStashing(false); setCommitting(false) }} /></>}
            <MenuItem id="pull" icon={A.pullFastForward} label="Pull (fast-forward only)" disabled={!canWrite || !git.upstream} onSelect={() => void run('terminal', ['git', 'pull', '--ff-only'])} />
            {!git.remote_url && <MenuItem id="publish" icon={A.publishRepository} label="Publish with GitHub CLI…" disabled={!canWrite} onSelect={() => void run('terminal', ['gh', 'repo', 'create'])} />}
            {git.remote_url && (!folder || !pr) && (!folder || threadClientOrNull(threadId, machineId)?.info?.features?.includes(PROJECT_ROOTS_PULL_REQUEST_FEATURE)) && <>
              <MenuSeparator />
              {!folder && <MenuItem id="list" label="Show PRs and issues" icon={N.pullRequest} onSelect={() => dock('links')} />}
              {!pr && <MenuItem id="create" label="Create pull request" disabled={!canWrite} onSelect={() => void run('pr')} />}
              {!pr && <MenuItem id="draft" label="Create draft pull request" disabled={!canWrite} onSelect={() => void run('pr', undefined, true)} />}
            </>}
          </>}
        </Menu>}
        {confirmingForce && branch && <div style={{ display: 'flex', flexDirection: 'column', padding: 6, gap: 6 }}>
          <Label size={12} color={t.text}>{`Force push ${branch} to ${pushRemote(git)}?`}</Label>
          <Label size={12} color={t.textSecondary}>{`This overwrites ${pushRemote(git)}/${branch} with this branch. Commits only on the remote are lost.`}</Label>
          <div style={{ display: 'flex', justifyContent: 'flex-end', gap: 4 }}>
            <Button size="sm" variant="ghost" onClick={() => setConfirmingForce(false)}>Cancel</Button>
            <Button size="sm" variant="destructive" disabled={!canWrite || !!blocker || !!writeHold} onClick={() => void run('forcePush')}>Force push</Button>
          </div>
        </div>}
        {committing && <div style={{ display: 'flex', flexDirection: 'column', padding: 6, gap: 6 }}>
          <TextArea label="Commit message" autoFocus minRows={2} maxRows={5} value={message} onChange={editMessage} placeholder={drafting ? 'Generating a draft…' : group ? 'Leave blank to generate one per repository' : 'Leave blank to generate a message'} />
          <div style={{ display: 'flex', alignItems: 'center', gap: 6 }}>
            <Checkbox testId="commit-include-unstaged" aria-label="Include unstaged" checked={staged === 0 ? true : includeUnstaged} disabled={staged === 0} onCheckedChange={pickIncludeUnstaged} />
            <Label size={12} color={t.text}>Include unstaged</Label>
            <Label size={12} color={t.textSecondary}>{staged === 0 ? 'Nothing staged' : includeUnstaged ? fileCountLabel(dirty.files) : `${staged} staged`}</Label>
          </div>
          {summary && <Label size={12} color={t.textSecondary}>{summary}</Label>}
          {(blocker ?? writeHold) && <Label size={12} color={t.textSecondary}>{blocker ?? writeHold}</Label>}
          <div style={{ display: 'flex', justifyContent: 'flex-end', gap: 4 }}>
            <Button size="sm" variant="ghost" onClick={() => setCommitting(false)}>Cancel</Button>
            <Button size="sm" disabled={!canWrite || !dirty.files || !!blocker || !!writeHold} onClick={() => void run('commit')}>Commit</Button>
            {remote && <Button size="sm" variant="primary" disabled={!canWrite || !dirty.files || !!blocker || !!writeHold} onClick={() => void run('commitPush')}>Commit &amp; push</Button>}
          </div>
        </div>}
        {stashing && !group && <div style={{ display: 'flex', flexDirection: 'column', padding: 6, gap: 6 }}>
          <TextArea label="Stash message" autoFocus minRows={1} maxRows={3} value={stashMessage} onChange={setStashMessage} placeholder="Stash message (optional)" />
          <div style={{ display: 'flex', alignItems: 'center', gap: 6 }}>
            <Checkbox testId="stash-include-untracked" aria-label="Include untracked files" checked={stashUntracked} onCheckedChange={setStashUntracked} />
            <Label size={12} color={t.text}>Include untracked files</Label>
          </div>
          <div style={{ display: 'flex', justifyContent: 'flex-end', gap: 4 }}>
            <Button size="sm" variant="ghost" onClick={() => setStashing(false)}>Cancel</Button>
            <Button size="sm" variant="primary" disabled={!canWrite || !!writeHold || !!stashBlock || !dirty.files} onClick={() => void runGitAction(() => gitCall().call('git.stash_create', { thread_id: threadId, ...scoped, message: stashMessage.trim() ? stashMessage : undefined, include_untracked: stashUntracked }), 'Changes stashed', 'stash changes', 'Stash')}>Stash</Button>
          </div>
        </div>}
        {showingStashes && !group && <div style={{ display: 'flex', flexDirection: 'column', padding: 6, gap: 6 }}>
          <Label size={12} color={t.textSecondary}>Apply keeps the stash entry. Pop applies and drops it.</Label>
          {stashes.some(stash => !stash.id) && <Label size={12} color={t.textSecondary}>Update Koko on this machine to apply, pop, or drop stashes safely.</Label>}
          {stashes.map(stash => <div key={stash.id ?? stash.index} style={{ display: 'flex', flexDirection: 'column', gap: 4 }}>
            <div style={{ display: 'flex', alignItems: 'center', gap: 6 }}>
              <Label size={12} color={t.text} truncate style={{ flexGrow: 1 }}>{stash.message}</Label>
              <Label size={11} color={t.textSecondary}>{stashAgeLabel(stash.created_at, Date.now())}</Label>
            </div>
            {confirmingDrop === (stash.id ?? String(stash.index))
              ? <div style={{ display: 'flex', alignItems: 'center', gap: 4 }}>
                  <Label size={12} color={t.text} style={{ flexGrow: 1 }}>{`Drop this stash? ${stash.message}`}</Label>
                  <Button size="sm" variant="ghost" disabled={!!busy} onClick={() => setConfirmingDrop(null)}>Cancel</Button>
                  <Button size="sm" variant="destructive" disabled={!canWrite || !!writeHold || !!stashBlock || !stash.id} onClick={() => void runGitAction(() => gitCall().call('git.stash_drop', { thread_id: threadId, ...scoped, index: stash.index, expected_id: stash.id }), 'Stash dropped', 'drop the stash', 'Drop stash')}>Drop</Button>
                </div>
              : <div style={{ display: 'flex', justifyContent: 'flex-end', gap: 4 }}>
                  <Button size="sm" variant="ghost" danger disabled={!canWrite || !!writeHold || !!stashBlock || !stash.id} onClick={() => setConfirmingDrop(stash.id ?? String(stash.index))}>Drop</Button>
                  <Button size="sm" variant="ghost" disabled={!canWrite || !!writeHold || !!stashBlock || !stash.id} onClick={() => void runGitAction(() => gitCall().call('git.stash_apply', { thread_id: threadId, ...scoped, index: stash.index, expected_id: stash.id }), 'Stash applied (entry kept)', 'apply the stash', 'Apply stash')}>Apply</Button>
                  <Button size="sm" disabled={!canWrite || !!writeHold || !!stashBlock || !stash.id} onClick={() => void runGitAction(() => gitCall().call('git.stash_pop', { thread_id: threadId, ...scoped, index: stash.index, expected_id: stash.id }), 'Stash popped', 'pop the stash', 'Pop stash')}>Pop</Button>
                </div>}
          </div>)}
          <div style={{ display: 'flex', justifyContent: 'flex-end' }}>
            <Button size="sm" variant="ghost" onClick={() => setShowingStashes(false)}>Close</Button>
          </div>
        </div>}
      </> : git && !group && !git.issue && <DetailRow label="Initialize Git" icon={N.repo} disabled={!canWrite} onClick={() => void run('terminal', ['git', 'init'])} />,
      pullRequest: group ? groupRows('pullRequest') : folder ? null : pr
        ? <DetailRow testId="environment-pr" icon={N.pullRequest} label={`#${pr.number} ${pr.title}`} tooltip={pr.title} trailing={hint(pr.is_draft ? 'Draft' : pr.state)} onClick={() => openTab(threadId, { kind: 'review' })} />
        : (hidden.gitActions || hidden.pullRequest === false) && git?.remote_url && <Menu width={228} trigger={() => <DetailRow decorative icon={N.pullRequest} spinning={busy === 'pr'} label="Pull requests" trailing={chevron} />}>
          <MenuItem id="list" label="Show PRs and issues" onSelect={() => dock('links')} />
          <MenuItem id="create" label="Create pull request" disabled={!canWrite} onSelect={() => void run('pr')} />
          <MenuItem id="draft" label="Create draft pull request" disabled={!canWrite} onSelect={() => void run('pr', undefined, true)} />
        </Menu>,
      scripts: <ScriptsDetails {...props} />,
      servers: <ServersDetails {...props} showEmpty={hidden.servers === false} />,
      automations: <AutomationDetails {...props} showEmpty={hidden.automations === false} />,
      links: <LinkedDetails {...props} git={git} showEmpty={hidden.links === false} />, tasks: <TasksDetails {...props} />,
      lineage: <LineageDetails {...props} />, sideChats: <SideChatDetails {...props} showEmpty={hidden.sideChats === false} />,
      usage: <UsageDetails {...props} />, context: <ContextDetails {...props} />, machineLoad: <MachineLoadDetails {...props} />,
      pinned: <PinnedMessages threadId={threadId} scope={scope} />,
      notes: <ThreadNote threadId={threadId} scope={scope} />,
    }
    return layout.order.map((id, i) => {
      if (hidden[id] || (id === 'environment' && environmentHeader)) return null
      if (!blocks[id]) return <EmptyDetail key={id} id={id} message={loading ? 'Checking Git…' : 'Unavailable in this workspace'} />
      const separate = i > 0 && !layout.empty[id] && (id === 'branch' || (standalone[id] && !standalone[layout.order[i - 1]!] && id !== 'repository'))
      return <Fragment key={id}>
        {separate && <div style={{ height: 1, flexShrink: 0, backgroundColor: t.borderLight, marginTop: 3, marginBottom: 3 }} />}
        {blocks[id]}
      </Fragment>
    })
  }
  return <div tabIndex={0} autoFocus={autoFocus} onKeyDown={e => { if (e.key === 'escape') escape() }} style={{ display: 'flex', flexDirection: 'column', maxHeight: Math.max(0, height - 14) }}>
    <div style={{ display: 'flex', alignItems: 'center', flexShrink: 0, minHeight: 28 }}>
      {environmentHeader ? environmentRow(thread) : <Label size={13} weight={600} color={t.text} style={{ flexGrow: 1, paddingLeft: 6 }}>{layout.sorting ? 'Reorder sections' : 'Thread details'}</Label>}
      {!layout.sorting && <>
        <Menu width={228} panel={{ maxHeight: Math.max(80, height - 32), overflow: 'scroll' }} align="end" testId="environment-tools" trigger={() => <Tip label="More thread actions" size={24} side="bottom"><IconButton label="More thread actions" size="sm" icon={A.threadMoreActions} /></Tip>}>
          {needsGit && <MenuItem id="refresh" testId="environment-refresh" label="Refresh Git status" icon={A.refreshGitStatus} disabled={loading} onSelect={refresh} />}
          <MenuSeparator />
          <MenuLabel>Open in right sidebar</MenuLabel>
          {dockPanels(!!thread?.coordinator_project_id, agentBrowser.enabled).map(({ id, label, icon }) =>
            <MenuItem key={id} id={id} label={label} icon={icon} onSelect={() => dock(id)} />)}
          <MenuItem id="browser" label="Browser" onSelect={() => { addBrowser(threadId); setDock(threadId, { open: true }) }} />
          <MenuItem id="terminal" label="Terminal" disabled={!live} onSelect={() => { setDock(threadId, { open: true }); void addTerminal(threadId) }} />
        </Menu>
      </>}
      <DetailSettings layout={layout} height={height - 32} />
      <Tip label="Close thread details" size={24} side="bottom"><IconButton testId="environment-close" label="Close thread details" icon={A.closeThreadDetails} size="sm" onClick={() => closeEnvironmentPanel()} /></Tip>
    </div>
    <div testId="environment-body" style={{ display: 'flex', flexDirection: 'column', overflow: 'scroll', minHeight: 0, maxHeight: bodyHeight }}>
      {layout.sorting ? <ReorderSections layout={layout} /> : <DetailVisibility.Provider value={layout}>
        {needsGit && error != null && <ProblemRow flush {...problemProps(branchProblem(error), { retry: refresh, projectId: thread?.project_id }, 'environment-problem')} />}
        {thread ? renderBlocks(thread) : <DetailRow spinning label="Loading thread…" />}
        {thread && layout.order.every(id => hidden[id] || layout.empty[id]) && <DetailRow label="Restore default sections" icon={N.refresh} onClick={layout.reset} />}
      </DetailVisibility.Provider>}
    </div>
  </div>
}
