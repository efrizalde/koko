import { activeEnvironment } from '../shell/environment.ts'
import { useNav } from '../nav/store.ts'
import { useEffect, useRef, useState, type ReactNode } from 'react'
import { motion } from '@gpuix/react'
import { GitCommitIcon, GithubIcon, Copy01Icon, ArrowUpRight01Icon } from '@hugeicons/core-free-icons'
import type { Diff, GitStatus, Thread } from '../../../../packages/koko-client/src/types.ts'
import type { ProblemView } from '../../../../packages/koko-client/src/problems.ts'
import { Icon, glyph } from '../icons.tsx'
import { N } from '../nav/glyphs.ts'
import { Menu, MenuItem, MenuLabel, MenuSeparator, muted } from '../nav/overlay.tsx'
import { surfaceShadow } from '../composer/Menu.tsx'
import { frostBackdrop, frostFill, useGlass } from '../platform/glass.ts'
import { onOpenEvent, requireThreadClient, threadClient, useApp, useThreadLive } from '../state.ts'
import type { KokoClient } from '../../../../packages/koko-client/src/client.ts'
import { openTab } from '../tabs/open.ts'
import { chooseTab, setDock, type DockTab } from '../dock/store.ts'
import { openWeb } from '../dock/Diff.tsx'
import { load, save } from '../shell/persist.ts'
import { toast } from '../shell/toasts.tsx'
import { errorMessage } from '../../../../packages/koko-client/src/problem.ts'
import { ProblemRow } from '../kit/Problem.tsx'
import { describe } from '../problems/describe.ts'
import { problemProps } from '../problems/props.ts'
import { toastProblem } from '../problems/toast.ts'
import { Label, REDUCED_MOTION, useTheme } from '../ui.tsx'
import { MatrixLoader } from '../MatrixLoader.tsx'
import { copyText } from '../transcript/store.ts'
import { environmentMotion, useEnvironmentPanel, useEnvironmentDock, openEnvironmentPanel, closeEnvironmentPanel, finishEnvironmentClose } from './store.ts'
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

// Changes is the plain pencil the dock's Changes view uses (`N.pencil`, Edit03): Edit02's underline put its ink 2.25 px below the
// label's baseline at 15 px tall, larger than every other glyph in the panel (12–13.7 px).
const G = { commit: glyph(GitCommitIcon), github: glyph(GithubIcon), changes: N.pencil, copy: glyph(Copy01Icon), external: glyph(ArrowUpRight01Icon) }
const SECTIONS = [['changes', 'Changes'], ['repository', 'Repository'], ['pullRequest', 'Pull request'], ['editor', 'Editor'], ['pinned', 'Pinned'], ['notes', 'Notes']] as const
type Section = typeof SECTIONS[number][0]
export function EnvironmentTrigger({ threadId }: { threadId: string }) {
  const keyed = useRef(false)
  const panel = useEnvironmentPanel()
  const open = panel?.threadId === threadId && !panel.leaving
  const toggle = (keyboard = false) => {
    if (open) return closeEnvironmentPanel()
    openEnvironmentPanel(threadId, keyboard)
  }
  return <IconButton testId="environment-toggle" label="Environment" icon={N.window} active={open} onClick={() => { const keyboard = keyed.current; keyed.current = false; toggle(keyboard) }} onKeyboard={() => { keyed.current = true }} />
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
  useEffect(() => { if (panel && (!visible || selected !== panel.threadId)) closeEnvironmentPanel(true) }, [selected, visible, panel?.threadId])
  if (!panel || !visible || selected !== panel.threadId || !dock) return null
  const { threadId, leaving, keyboard } = panel
  return <motion.div
    initial={keyboard || REDUCED_MOTION || panelMs === 0 ? false : { opacity: 0, translateX: 288 }}
    animate={{ opacity: leaving ? 0 : 1, translateX: leaving && !REDUCED_MOTION && !keyboard && panelMs !== 0 ? 288 : 0 }}
    transition={REDUCED_MOTION || keyboard || panelMs === 0 ? { duration: 0 } : environmentMotion()}
    onMotionComplete={() => { if (leaving) finishEnvironmentClose(panel.generation) }}
    style={{ position: 'absolute', left: dock.x + dock.width - 300, top: dock.y + 12, pointerEvents: leaving ? 'none' : 'auto' }}>
    <div testId="environment-panel" tabIndex={0} autoFocus onKeyDown={(e) => { if (e.key === 'escape') closeEnvironmentPanel() }}
      backdrop={frostBackdrop(g, 'menus', 16)}
      style={{ display: 'flex', flexDirection: 'column', width: 288, maxHeight: Math.max(120, dock.height - 24), overflow: 'scroll', padding: 6, gap: 2, borderRadius: 16, borderWidth: 1, borderColor: g.on ? g.frostRim : t.borderLight, backgroundColor: frostFill(g, 'menus', t.popover, 'frostMenu'), ...(g.on ? {} : { boxShadow: surfaceShadow(t) }), pointerEvents: leaving ? 'none' : 'auto' }}>
      <EnvironmentPanel key={threadId} threadId={threadId} />
    </div>
  </motion.div>
}

/** `glyph`: a smaller drawing inside the same 16 px slot, for a mark whose ink fills its whole box (GitHub's). `detail` is
 *  a second line under the label, aligned with it: a disabled row uses it to say why. */
function Row({ icon, label, trailing, onClick, disabled, testId, decorative, spinning, glyph: glyphSize, detail }: { icon: string; label: string; trailing?: ReactNode; onClick?: () => void; disabled?: boolean; testId?: string; decorative?: boolean; spinning?: boolean; glyph?: number; detail?: string }) {
  const t = useTheme()
  return <div testId={testId} tabIndex={onClick && !disabled ? 0 : -1} onClick={disabled ? undefined : onClick} onKeyDown={(e) => { if (!disabled && (e.key === 'enter' || e.key === 'space')) onClick?.() }}
    style={{ display: 'flex', flexDirection: 'column', minWidth: 0, width: '100%', borderRadius: 8, opacity: disabled ? 0.5 : 1, pointerEvents: decorative ? 'none' : 'auto', hover: { backgroundColor: t.buttonSecondaryHover } }}>
    <div style={{ display: 'flex', alignItems: 'center', gap: 8, minWidth: 0, width: '100%', minHeight: 29, paddingLeft: 8, paddingRight: 8, paddingTop: 4, paddingBottom: 4 }}>
      {spinning || glyphSize ? <div style={{ width: 16, height: 16, flexShrink: 0, display: 'flex', alignItems: 'center', justifyContent: 'center' }}>{spinning ? <MatrixLoader variant="orbit" /> : <Icon source={icon} size={glyphSize} color={t.text} />}</div> : <Icon source={icon} size={16} color={t.text} />}<Label color={t.text} size={14} lineHeight={21} truncate style={{ flexGrow: 1 }}>{label}</Label><div style={{ display: 'flex', alignItems: 'center', gap: 4, pointerEvents: 'none' }}>{trailing}</div>
    </div>
    {detail && <Label color={muted(t, 0.55)} size={12} lineHeight={17} style={{ paddingLeft: 32, paddingRight: 8, paddingBottom: 4 }}>{detail}</Label>}
  </div>
}
function SectionTitle({ children }: { children: string }) {
  const t = useTheme()
  return <><div style={{ height: 1, backgroundColor: t.borderLight, marginTop: 4, marginBottom: 4 }} /><Label color={muted(t, 0.4)} size={13} lineHeight={16} style={{ paddingLeft: 8, paddingTop: 4, paddingBottom: 4 }}>{children}</Label></>
}

/** The words for a failed read of the branch. A "not found" that names nothing is a guess, so it says only what to do; a machine that is away says so. */
function branchProblem(error: unknown): ProblemView {
  const view = describe(error, { action: 'load this branch', goal: 'see this branch' })
  return view.kind === 'not_found' && !view.subject ? { ...view, body: 'Try again. If it keeps failing, show details and report it.', action: { id: 'retry', label: 'Try again' } } : view
}

function EnvironmentPanel({ threadId }: { threadId: string }) {
  const t = useTheme()
  const thread = useApp((s) => s.open.thread ?? s.threads.find((th) => th.id === threadId)) as Thread | undefined
  const project = useApp((s) => s.projects.find((p) => p.id === thread?.project_id))
  const [hidden, setHidden] = useState(() => load<Partial<Record<Section, boolean>>>('koko.env.hidden', {}))
  const [notesOpen, setNotesOpen] = useState(() => load('koko.env.notes', true))
  const [git, setGit] = useState<GitStatus | null>(null)
  const [diff, setDiff] = useState<Diff | null>(null)
  const [error, setError] = useState<unknown>(null)
  const [busy, setBusy] = useState(false)
  const [termBusy, setTermBusy] = useState(false)
  const [reload, setReload] = useState(0)
  const refresh = () => setReload((n) => n + 1)
  // The thread may live on another machine than this one: its git status, diff and commits are that machine's.
  const machineId = useApp((s) => s.selectedMachineId)
  useEffect(() => {
    let live = true
    setError(null)
    let client: KokoClient
    try { client = requireThreadClient(threadId, machineId) } catch (e) { setGit(null); setDiff(null); setError(e); return }
    // A new thread has no checkpoint yet. Its diff failure must not hide valid
    // repository information (branch, remotes and working-tree status).
    void Promise.allSettled([client.call('git.status', { thread_id: threadId }), client.call('threads.diff', { thread_id: threadId, include_patch: false })]).then(([status, changes]) => {
      if (!live) return
      setGit(status.status === 'fulfilled' ? status.value : null)
      setDiff(changes.status === 'fulfilled' ? changes.value : null)
      const failures = [status, changes].filter((result): result is PromiseRejectedResult => result.status === 'rejected' && !(result === changes && errorMessage(result.reason).includes('thread has no checkpoints yet')))
      // One cause usually fails both calls (Git missing, the machine away): the first is the one to explain.
      setError(failures.length ? failures[0].reason ?? new Error('Unknown failure') : null)
    })
    return () => { live = false }
  }, [threadId, machineId, reload])
  useEffect(() => onOpenEvent((e) => { if (e.thread_id === threadId && (e.kind === 'turn_completed' || e.kind === 'turn_failed')) refresh() }), [threadId])
  const cwd = thread?.cwd ?? project?.path ?? ''
  const group = !!thread && isGroupThread(thread)
  const included = includedMembers(thread?.members)
  const dirty = group && thread ? groupDirty(thread, diff, git) : { files: 0, repos: 0 }
  const chevron = <Icon source={N.chevronDown} size={12} color={t.textSecondary} />
  const external = <Icon source={G.external} size={14} color={t.text} />
  const local = activeEnvironment().local
  // "Open terminal here": a shell in this thread's worktree, started by the daemon that runs the thread, which
  // resolves the folder from its own thread record. Disabled with its reason when there is no worktree to open
  // in, or when that machine cannot be reached to start a shell.
  const live = useThreadLive(threadId, machineId)
  const here = terminalHereState({ worktreePath: thread ? thread.worktree?.path ?? null : undefined, live, machineName: machineNameOf(machineId) })
  // Set synchronously on activation, before any re-render: a held Enter key repeats keydowns, and the
  // panel stays mounted through its closing slide, so the row must not open a second shell either way.
  const termOpening = useRef(false)
  const openTerminalHere = async () => {
    if (!here.enabled || termOpening.current) return
    termOpening.current = true
    setTermBusy(true)
    try {
      const info = await requireThreadClient(threadId, machineId).call('terminals.create', { thread_id: threadId, cols: 100, rows: 24 })
      // The panel holds keyboard focus while it is open; closing it hands focus to the new terminal tab,
      // whose screen focuses itself when it attaches. The row stays busy through the closing slide.
      closeEnvironmentPanel()
      openTab(threadId, { kind: 'terminal', id: info.id })
    } catch (e) { termOpening.current = false; setTermBusy(false); toastProblem(e, { action: 'open a terminal', retry: () => void openTerminalHere(), projectId: thread?.project_id }) }
  }
  const dock = (tab: DockTab) => { chooseTab(threadId, tab); setDock(threadId, { open: true }) }
  const run = async (kind: 'commit' | 'pr') => {
    if (busy) return
    setBusy(true)
    let client: KokoClient | undefined
    const stale = () => { try { return threadClient(threadId, machineId) !== client } catch { return false } }
    try {
      client = requireThreadClient(threadId, machineId)
      if (kind === 'commit') {
        const result = await client.call('git.commit', { thread_id: threadId })
        if (stale()) return
        toast('Committed', { description: result.message })
      } else {
        const result = await client.call('github.pr.create', { thread_id: threadId })
        if (stale()) return
        toast('Pull request opened', { description: result.title, action: { label: 'Open', onClick: () => openWeb(result.url) } })
      }
      refresh()
    } catch (e) { if (client && stale()) return; toastProblem(e, kind === 'commit' ? { action: 'commit', projectId: thread?.project_id } : { action: 'create the pull request', goal: 'create pull requests', projectId: thread?.project_id }) } finally { setBusy(false) }
  }
  return <>
    <div style={{ display: 'flex', alignItems: 'center', justifyContent: 'space-between', paddingLeft: 8 }}><Label color={muted(t, 0.4)} size={14} lineHeight={21}>Environment</Label>
      <Menu testId="environment-sections" align="end" width={192} trigger={() => <IconButton label="Sections" icon={N.settings} glyph={14} />}><MenuLabel>Sections</MenuLabel>{SECTIONS.map(([key, label]) => <MenuItem key={key} id={key} testId={`environment-section-${key}`} label={label} checked={!hidden[key]} keepOpen onSelect={() => { const next = { ...hidden, [key]: !hidden[key] }; setHidden(next); save('koko.env.hidden', next) }} />)}</Menu>
    </div>
    {error != null && <ProblemRow flush {...problemProps(branchProblem(error), { retry: refresh, projectId: thread?.project_id }, 'environment-problem')} />}
    {!hidden.changes && <Row testId="environment-changes" icon={G.changes} label="Changes" disabled={!diff?.files.length} onClick={() => dock('changes')} trailing={(diff?.files.length ?? 0) > 0 && <><Label color={t.green} size={12}>{`+${diff?.files.reduce((n, f) => n + f.additions, 0) ?? 0}`}</Label><Label color={t.red} size={12}>{`−${diff?.files.reduce((n, f) => n + f.deletions, 0) ?? 0}`}</Label></>} />}
    <Menu testId="environment-running" width={260} trigger={() => <Row decorative icon={thread?.worktree ? N.worktree : N.laptop} label={thread?.worktree ? 'Worktree' : local ? 'Local' : 'Remote'} trailing={group ? <><Label color={t.textSecondary} size={12}>{repoBadge(included.length)}</Label>{chevron}</> : chevron} />}><MenuLabel>Running in</MenuLabel><MenuItem id="cwd" label={cwd || 'Local'} checked disabled={!local || !cwd} onSelect={() => revealQuietly(cwd)} /></Menu>
    <Row testId="environment-terminal-here" icon={DOCK_ICONS.terminal} label="Open terminal here" spinning={termBusy} disabled={!here.enabled || termBusy} detail={!here.enabled ? here.reason : undefined} onClick={() => void openTerminalHere()} />
    {git?.is_git && <><Menu testId="environment-branch" width={260} trigger={() => <Row decorative icon={N.branch} label={(group ? thread?.worktree?.branch : null) ?? git.branch ?? 'detached'} trailing={group ? <><Label color={t.textSecondary} size={12}>{`in ${repoBadge(included.length)}`}</Label>{chevron}</> : chevron} />}><MenuLabel>Branch</MenuLabel><MenuItem id="branch" label={git.branch ?? 'detached'} detail={`${git.ahead ? `↑${git.ahead}` : ''}${git.behind ? ` ↓${git.behind}` : ''}`} disabled onSelect={() => {}} />{git.upstream && <MenuItem id="upstream" label={`Tracks ${git.upstream}`} disabled onSelect={() => {}} />}<MenuSeparator /><MenuItem id="copy" icon={G.copy} label="Copy branch name" onSelect={() => copyText(git.branch ?? '')} /></Menu>
      <Row testId="environment-commit" icon={G.commit} spinning={busy} label="Commit and push" disabled={busy || (group ? dirty.files : git.dirty_files) === 0} onClick={() => void run('commit')} trailing={group ? (dirty.files > 0 ? <Label color={t.textSecondary} size={12}>{commitDetail(dirty.files, dirty.repos)}</Label> : chevron) : git.dirty_files > 0 ? <Label color={t.textSecondary} size={12}>{String(git.dirty_files)}</Label> : chevron} />
    </>}
    {/* A group: one row per repository and one pull request per changed repository (`dock/GroupDiff.tsx`). */}
    {group && thread && (!hidden.repository || !hidden.pullRequest) && <GroupEnvironmentRows thread={thread} diff={diff} git={git} onChanged={refresh}
      divider={<div style={{ height: 1, backgroundColor: t.borderLight, marginTop: 4, marginBottom: 4 }} />}
      title={(text) => <Label color={muted(t, 0.4)} size={13} lineHeight={16} style={{ paddingLeft: 8, paddingTop: 4, paddingBottom: 4 }}>{text}</Label>}
      row={({ key, busy, detail, ...props }) => detail
        ? <div key={key} style={{ display: 'flex', flexDirection: 'column' }}><Row {...props} spinning={busy} /><Label color={muted(t, 0.55)} size={12} lineHeight={17} style={{ paddingLeft: 32, paddingRight: 8, paddingBottom: 4 }}>{detail}</Label></div>
        : <Row key={key} {...props} spinning={busy} />} />}
    {!group && !hidden.repository && git?.remote_url && <><SectionTitle>Repository</SectionTitle><Row icon={G.github} glyph={14} label={/[:/]([^/:]+\/[^/]+?)(?:\.git)?$/.exec(git.remote_url)?.[1] ?? git.remote_url} trailing={external} onClick={() => openWeb(git.remote_url!.replace(/^git@([^:]+):/, 'https://$1/').replace(/\.git$/, ''))} /></>}
    {!group && !hidden.pullRequest && git?.is_git && <><SectionTitle>Pull request</SectionTitle>{git.pull_request ? <Row testId="environment-pr" icon={N.pullRequest} label={`#${git.pull_request.number} ${git.pull_request.title}`} trailing={<>{git.pull_request.is_draft && <div style={{ paddingLeft: 6, paddingRight: 6, paddingTop: 1, paddingBottom: 1, borderRadius: 9999, backgroundColor: t.buttonSecondary }}><Label color={muted(t, 0.6)} size={10}>Draft</Label></div>}{external}</>} onClick={() => openTab(threadId, { kind: 'review' })} /> : <Row icon={N.pullRequest} spinning={busy} label="Create pull request" disabled={busy || !git.remote_url} onClick={() => void run('pr')} />}</>}
    {!hidden.editor && <><SectionTitle>Editor</SectionTitle><Row testId="environment-editor" icon={N.layoutSidebar} label="Editor view" onClick={() => dock('explorer')} /><Menu testId="environment-folder" width={192} trigger={() => <Row decorative icon={N.folder} label={osLabels().openFolder} trailing={chevron} />}><MenuItem id="reveal" icon={N.folder} label={osLabels().reveal} disabled={!local || !cwd} onSelect={() => revealQuietly(cwd)} /><MenuItem id="open" icon={G.external} label="Open folder" disabled={!local || !cwd} onSelect={() => openQuietly(cwd)} /><MenuItem id="copy" icon={G.copy} label="Copy path" onSelect={() => copyText(cwd)} /></Menu></>}
    {!hidden.pinned && <PinnedMessages threadId={threadId} />}
    {!hidden.notes && <><div style={{ height: 1, backgroundColor: t.borderLight, marginTop: 4, marginBottom: 4 }} /><div testId="environment-notes-toggle" tabIndex={0} aria-expanded={notesOpen} onClick={() => { setNotesOpen(!notesOpen); save('koko.env.notes', !notesOpen) }} onKeyDown={(e) => { if (e.key === 'enter' || e.key === 'space') { setNotesOpen(!notesOpen); save('koko.env.notes', !notesOpen) } }} style={{ display: 'flex', alignItems: 'center', justifyContent: 'space-between', gap: 8, minHeight: 25, paddingLeft: 8, paddingRight: 8, paddingTop: 4, paddingBottom: 4, borderRadius: 8, hover: { backgroundColor: t.buttonSecondaryHover } }}><Label color={muted(t, 0.4)} size={13} lineHeight={16}>Notes</Label><Icon source={notesOpen ? N.chevronDown : N.chevronRight} size={12} color={muted(t, 0.6)} /></div>{notesOpen && <div style={{ display: 'flex', flexDirection: 'column', paddingTop: 2 }}><ThreadNote key={threadId} threadId={threadId} /></div>}</>}
  </>
}
