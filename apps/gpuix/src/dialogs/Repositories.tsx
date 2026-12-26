// "Repositories" (L3 sheet 3 with the user's §8 answers): the members of a group project, edited in place. Every change is
// one `projects.update` with the full list and saves at once; Done only closes. Removing is reversible, so it acts at
// once and offers Undo (8 s, or until the dialog closes) instead of a confirmation. The primary is the group folder when
// it is a member, else the first by path: it is shown, never chosen (no "Make primary"). "Also copy into worktrees" lists
// the top-level entries of the group folder the user picked for new worktree containers; nothing is pre-picked.
import { useGpuix, useWindowSize } from '@gpuix/react'
import { homedir } from 'node:os'
import { useEffect, useRef, useState, type ReactNode } from 'react'
import {
  GROUP_COPY,
  canRemoveMember,
  cloneProgressLabel,
  instructionsCreatedText,
  memberMissingError,
  memberMissingLabel,
  memberNotGitError,
  memberSelectionError,
  orderMemberPaths,
} from '../../../../packages/koko-client/src/groups.ts'
import type { MemberState, PendingMember, Project, ProjectMember, RepoCandidate } from '../../../../packages/koko-client/src/types.ts'
import { Badge } from '../kit/Badge.tsx'
import { useEscapeLayer } from '../kit/AlertDialog.tsx'
import { Button } from '../kit/Button.tsx'
import { RADIUS, useControls } from '../kit/controls.ts'
import { IconButton } from '../kit/IconButton.tsx'
import { ProblemRow } from '../kit/Problem.tsx'
import { Spinner } from '../kit/Spinner.tsx'
import { TokenChip } from '../kit/TokenChip.tsx'
import { Checklist, ChecklistHeader } from '../groups/Checklist.tsx'
import { copyChoices, folderName, isSelectable, mergeCandidates, nonMembers, orderCandidates, relativeInside, remoteSlug, tildify, toggled } from '../groups/model.ts'
import { loadMemberStatus, updateGroup, useMemberStatus } from '../groups/store.ts'
import { Icon } from '../icons.tsx'
import { Rise } from '../motion/kit.tsx'
import { describe, problemLine } from '../problems/describe.ts'
import { N } from '../nav/glyphs.ts'
import { Dialog, DialogHeader, Menu, MenuItem, MenuSeparator, useDialogClose } from '../nav/overlay.tsx'
import { activeEnvironment } from '../shell/environment.ts'
import { toast } from '../shell/toasts.tsx'
import { addProjectToCurrentSpace } from '../spaces/add.ts'
import { projectClient, requireProjectClient, useApp } from '../state.ts'
import { FONT_MONO } from '../theme.ts'
import { Label, useTheme } from '../ui.tsx'
import { openQuietly, osLabels, revealQuietly } from '../platform/os.ts'
import { isPrimary } from '../platform/keys.ts'
import { A } from '../motion/actionGlyphs.ts'
import { addRepositoriesSpoken, repositoriesSpoken } from './repositoriesSpoken.ts'

const UNDO_MS = 8000

export function Repositories({ projectId, close }: { projectId: string; close: () => void }) {
  const project = useApp((s) => s.projects.find((p) => p.id === projectId))
  // The project left (removed, another environment): nothing to edit.
  useEffect(() => { if (!project) close() }, [project])
  if (!project) return null
  return (
    <Dialog onClose={close} width={512} testId="repositories">
      <RepositoriesBody project={project} close={close} />
    </Dialog>
  )
}

function RepositoriesBody({ project, close }: { project: Project; close: () => void }) {
  const [mode, setMode] = useState<'list' | 'add'>('list')
  return mode === 'add'
    ? <AddRepositories project={project} onDone={() => setMode('list')} />
    : <MemberList project={project} close={close} onAdd={() => setMode('add')} />
}

type MemberAction =
  | { kind: 'retrying' | 'creating' }
  | { kind: 'cancelling' | 'dismissing'; name: string; path: string }

function MemberList({ project, close, onAdd }: { project: Project; close: () => void; onAdd: () => void }) {
  const t = useTheme()
  const c = useControls()
  const { renderer } = useGpuix()
  const window = useWindowSize({ intervalMs: 250 })
  const exit = useDialogClose()
  const local = activeEnvironment().local
  const status = useMemberStatus(project.id)
  const [error, setError] = useState('')
  const [removed, setRemoved] = useState<{ name: string; before: string[] } | null>(null)
  const [action, setActionState] = useState<MemberAction | null>(null)
  const actionRef = useRef<MemberAction | null>(null)
  const setAction = (next: MemberAction | null) => { actionRef.current = next; setActionState(next) }
  const retrying = action?.kind === 'retrying'
  const creating = action?.kind === 'creating'
  const cancelling = action?.kind === 'cancelling' ? action.path : ''
  const dismissing = action?.kind === 'dismissing' ? action.path : ''
  const [copyOpen, setCopyOpen] = useState(false)
  useEscapeLayer(copyOpen)
  const undoTimer = useRef<ReturnType<typeof setTimeout> | null>(null)
  useEffect(() => { void loadMemberStatus(project.id, true) }, [project.id])
  useEffect(() => () => { if (undoTimer.current) clearTimeout(undoTimer.current) }, [])
  // Repositories another machine added: cloning ones show until they land, failed ones offer Try again.
  const pending = status?.pending ?? []
  const adding = pending.some((m) => !m.problem && !m.dismissed)
  useEffect(() => {
    if (!adding) return
    const timer = setInterval(() => void loadMemberStatus(project.id, true), 1000)
    return () => clearInterval(timer)
  }, [adding, project.id])
  const retryPending = async (copyLarge: boolean, shallow = false) => {
    if (actionRef.current) return
    setAction({ kind: 'retrying' }); setError('')
    try {
      await requireProjectClient(project.id).call('projects.members.retry', { project_id: project.id, ...(copyLarge ? { copy_large: true } : {}), ...(shallow ? { shallow: true } : {}) })
      await loadMemberStatus(project.id, true)
    } catch (e) { setError(problemLine(e, { action: 'add the repositories' })) } finally { setAction(null) }
  }

  const cancelPending = async (path: string, name: string) => {
    if (actionRef.current) return
    setAction({ kind: 'cancelling', path, name }); setError('')
    try {
      await requireProjectClient(project.id).call('projects.members.cancel', { project_id: project.id, path })
      await loadMemberStatus(project.id, true)
    } catch (e) { setError(problemLine(e, { action: 'cancel the clone' })) } finally { setAction(null) }
  }

  const dismissPending = async (path: string, name: string) => {
    if (actionRef.current) return
    setAction({ kind: 'dismissing', path, name }); setError('')
    try {
      await requireProjectClient(project.id).call('projects.members.dismiss', { project_id: project.id, path })
      await loadMemberStatus(project.id, true)
    } catch (e) { setError(problemLine(e, { action: 'dismiss the failure' })) } finally { setAction(null) }
  }

  const members = project.members ?? []
  const paths = members.map((m) => m.path)
  const folder = local ? tildify(project.path, homedir()) : project.path
  const group = folderName(project.path)
  const stateOf = (path: string): MemberState | undefined => status?.members.find((m) => m.path === path)
  const atMinimum = !canRemoveMember(members.length)
  const broken = members.find((m) => m.status !== 'ok')

  const save = async (next: string[]) => {
    setError('')
    try { await updateGroup(project.id, { members: orderMemberPaths(next) }) } catch (e) { setError(problemLine(e, { action: 'update the repositories' })); throw e }
  }
  const remove = async (member: ProjectMember) => {
    const before = paths
    try { await save(paths.filter((p) => p !== member.path)) } catch { return }
    setRemoved({ name: member.name, before })
    if (undoTimer.current) clearTimeout(undoTimer.current)
    undoTimer.current = setTimeout(() => setRemoved(null), UNDO_MS)
  }
  const undo = async () => {
    if (!removed) return
    const before = removed.before
    setRemoved(null)
    await save(before).catch(() => {})
  }
  const locate = async (member: ProjectMember) => {
    const picked = (await renderer?.promptForPaths?.({ directories: true, files: false, prompt: GROUP_COPY.locate.replace('…', '') }))?.[0]
    if (!picked) return
    const relative = relativeInside(project.path, picked)
    if (relative === null) return setError(GROUP_COPY.outsideFolderError(group))
    await save(paths.map((p) => (p === member.path ? relative : p))).catch(() => {})
  }
  const createFiles = async () => {
    if (actionRef.current) return
    setAction({ kind: 'creating' }); setError('')
    try {
      const result = await requireProjectClient(project.id).call('projects.instructions.create', { project_id: project.id })
      toast(instructionsCreatedText(result.created, group))
      void loadMemberStatus(project.id, true)
    } catch (e) { setError(problemLine(e, { action: 'create the instruction files' })) } finally { setAction(null) }
  }
  const reveal = (path: string) => { if (local) revealQuietly(path) }
  const openFile = (path: string) => { if (local) openQuietly(path) }
  const absolute = (member: string) => (member === '.' ? project.path : `${project.path}/${member}`)

  const shared = status ? [status.agents_md && 'AGENTS.md', status.claude_md && 'CLAUDE.md'].filter((f): f is string => !!f) : []
  const copy = project.worktree_copy ?? []
  const choices = copyChoices(status?.copy_candidates ?? [], copy, paths)
  const saveCopy = (next: string[]) => updateGroup(project.id, { worktree_copy: next }).catch((e) => setError(problemLine(e, { action: 'save the copied files' })))
  const brokenLine = broken && !error ? (broken.status === 'missing' ? memberMissingError(broken.name, folder) : memberNotGitError(broken.name)) : ''

  return (
    <>
      <div role="status" aria-live="polite" aria-label={repositoriesSpoken({ error, action, removedLine: removed ? GROUP_COPY.removed(removed.name) : '', brokenLine })} style={{ position: 'absolute', left: 0, top: 0, width: 1, height: 1, opacity: 0, pointerEvents: 'none' }} />
      <DialogHeader title={GROUP_COPY.repositories} description={`${project.name} · ${folder}`} onClose={close} />
      <div style={{ display: 'flex', flexDirection: 'column', gap: 12, paddingLeft: 16, paddingRight: 16, paddingBottom: 16, paddingTop: 4 }}>
        <div testId="repositories-list" style={{ display: 'flex', flexDirection: 'column', borderRadius: RADIUS.lg, borderWidth: 1, borderColor: t.borderLight, overflow: 'hidden' }}>
          {members.map((member, i) => (
            <MemberRow
              key={member.path}
              member={member}
              state={stateOf(member.path)}
              primary={i === 0}
              first={i === 0}
              folder={folder}
              local={local}
              atMinimum={atMinimum}
              onRemove={() => void remove(member)}
              onLocate={() => void locate(member)}
              onReveal={() => reveal(absolute(member.path))}
              onOwnProject={() => void addProjectToCurrentSpace(absolute(member.path)).catch((e) => setError(problemLine(e, { action: 'add this project' })))}
            />
          ))}
          {pending.map((member) => <PendingRow key={`pending-${member.path}`} member={member} compact={window.width < 520} locked={!!action} cancelling={cancelling === member.path} onCancel={() => void cancelPending(member.path, member.name)} dismissing={dismissing === member.path} onDismiss={() => void dismissPending(member.path, member.name)} retrying={retrying} onRetry={() => void retryPending(false)} />)}
        </div>
        {pending.filter((m) => m.problem).map((member) => {
          const view = describe({ data: { problem: member.problem } }, { action: `add ${member.name}` })
          return (
            <ProblemRow
              key={`pending-problem-${member.path}`}
              tone="warning"
              title={view.title}
              body={view.body}
              primary={{ label: view.action?.label ?? 'Try again', busy: retrying, disabled: !!action && !retrying, onClick: () => void retryPending(view.action?.params?.copy_large === true), testId: `repositories-pending-retry-${member.path}` }}
              secondary={{ label: GROUP_COPY.shallowClone, busy: retrying, disabled: !!action && !retrying, onClick: () => void retryPending(false, true), testId: `repositories-pending-shallow-${member.path}` }}
              detail={view.detail}
              testId={`repositories-pending-problem-${member.path}`}
            />
          )
        })}
        <div style={{ display: 'flex' }}>
          <Button testId="repositories-add" variant="ghost" size="sm" icon={N.plus} disabled={!!action} onClick={onAdd}>{GROUP_COPY.addRepositories}</Button>
        </div>
        {removed && (
          <Rise kind="row">
            <div testId="repositories-undo" style={{ display: 'flex', alignItems: 'center', gap: 8, minHeight: 36, paddingLeft: 12, paddingRight: 4, borderRadius: RADIUS.md, backgroundColor: c.ink(0.04) }}>
              <Label color={t.text} size={13} lineHeight={18} truncate style={{ flexGrow: 1 }}>{GROUP_COPY.removed(removed.name)}</Label>
              <Button testId="repositories-undo-button" variant="ghost" size="sm" onClick={() => void undo()}>{GROUP_COPY.undo}</Button>
            </div>
          </Rise>
        )}
        {brokenLine && <Label color={t.red} size={12} lineHeight={17}>{brokenLine}</Label>}
        {error && <Label color={t.red} size={12} lineHeight={17}>{error}</Label>}
        <Label color={t.textTertiary} size={12} lineHeight={17}>{GROUP_COPY.membersNote}</Label>

        <Section title={GROUP_COPY.sharedInstructions}>
          <div style={{ display: 'flex', alignItems: 'center', gap: 10, minHeight: 48, paddingLeft: 12, paddingRight: 8, paddingTop: 8, paddingBottom: 8, borderRadius: RADIUS.lg, borderWidth: 1, borderColor: t.borderLight }}>
            <Icon source={N.file} size={16} color={t.textSecondary} />
            <div style={{ display: 'flex', flexDirection: 'column', flexGrow: 1, minWidth: 0 }}>
              <Label color={t.text} size={13} lineHeight={18}>{shared.length ? shared.join(', ') : GROUP_COPY.notSetUp}</Label>
              {shared.length
                ? <Label color={t.textTertiary} size={11.5} lineHeight={16} font={FONT_MONO}>{`${group}/`}</Label>
                : <Label color={t.textSecondary} size={12} lineHeight={17}>{GROUP_COPY.notSetUpDetail(group)}</Label>}
            </div>
            {status && (shared.length === 2
              ? local && <Button testId="repositories-open-agents" variant="ghost" size="sm" onClick={() => openFile(`${project.path}/AGENTS.md`)}>{GROUP_COPY.openAgentsMd}</Button>
              : <Button testId="repositories-create-files" size="sm" busy={creating} disabled={!!action && !creating} onClick={() => void createFiles()}>{creating ? GROUP_COPY.creating : GROUP_COPY.createFiles}</Button>)}
          </div>
        </Section>

        <Section title={GROUP_COPY.alsoCopy} detail={GROUP_COPY.alsoCopyDetail(group)}>
          <div testId="repositories-copy" style={{ display: 'flex', flexWrap: 'wrap', alignItems: 'center', gap: 6 }}>
            {copy.map((name) => (
              <TokenChip key={name} testId={`repositories-copy-${name}`} lead={<Icon source={status?.copy_candidates?.find((e) => e.name === name)?.is_dir === false ? N.file : N.folder} size={12} color={t.textSecondary} />} onRemove={() => void saveCopy(copy.filter((n) => n !== name))} removeLabel={`Stop copying ${name}`}>{name}</TokenChip>
            ))}
            {copy.length === 0 && <Label color={t.textTertiary} size={12} lineHeight={24}>{GROUP_COPY.alsoCopyEmpty}</Label>}
            <Menu testId="repositories-copy-add" open={copyOpen} onOpenChange={setCopyOpen} priority={7} align="start" width={240} trigger={(open) => <Button variant="ghost" size="sm" icon={N.plus} chevron={false} disabled={!choices.length} trailing={null} label={GROUP_COPY.alsoCopyAdd} style={open ? { backgroundColor: c.ghost.hover } : undefined}>{GROUP_COPY.alsoCopyAdd}</Button>}>
              {choices.map((entry) => (
                <MenuItem key={entry.name} id={entry.name} testId={`repositories-copy-choice-${entry.name}`} icon={entry.is_dir ? N.folder : N.file} label={entry.is_dir ? `${entry.name}/` : entry.name} onSelect={() => void saveCopy([...copy, entry.name].sort())} />
              ))}
            </Menu>
          </div>
        </Section>

        <div style={{ display: 'flex', justifyContent: 'flex-end', paddingTop: 4 }}>
          <Button testId="repositories-done" variant="primary" onClick={() => (exit ? exit() : close())}>{GROUP_COPY.done}</Button>
        </div>
      </div>
    </>
  )
}

function Section({ title, detail, children }: { title: string; detail?: string; children: ReactNode }) {
  const t = useTheme()
  return (
    <div style={{ display: 'flex', flexDirection: 'column', gap: 6, paddingTop: 4 }}>
      <div style={{ display: 'flex', flexDirection: 'column', gap: 2, paddingLeft: 2 }}>
        <Label color={t.textSecondary} size={12} lineHeight={16} weight={500}>{title}</Label>
        {detail && <Label color={t.textTertiary} size={12} lineHeight={17}>{detail}</Label>}
      </div>
      {children}
    </div>
  )
}

/** A repository another machine added to this group: cloning here, or waiting for Try again. Never first in the list. */
function PendingRow({ member, compact, locked, cancelling, onCancel, dismissing, onDismiss, retrying, onRetry }: { member: PendingMember; compact: boolean; locked: boolean; cancelling: boolean; onCancel: () => void; dismissing: boolean; onDismiss: () => void; retrying: boolean; onRetry: () => void }) {
  const t = useTheme()
  return (
    <div testId={`repositories-pending-${member.path}`} style={{ display: 'flex', alignItems: 'center', gap: 10, minHeight: 50, paddingLeft: 12, paddingRight: 12, paddingTop: 7, paddingBottom: 7, borderTopWidth: 1, borderColor: t.borderLight }}>
      <Icon source={member.problem ? N.alert : N.repo} size={16} color={member.problem ? t.warning : t.textTertiary} />
      <div style={{ display: 'flex', flexDirection: 'column', flexGrow: 1, minWidth: 0 }}>
        <Label color={t.textSecondary} size={13} lineHeight={18} weight={500} truncate>{member.name}</Label>
        {member.dismissed
          ? <Label color={t.textTertiary} size={12} lineHeight={16}>{GROUP_COPY.notAddedHere}</Label>
          : <Label color={t.textTertiary} size={11.5} lineHeight={16} font={FONT_MONO} truncate>{remoteSlug(member.remote_url) ?? member.path}</Label>}
      </div>
      {member.problem && (
        <Button testId={`repositories-pending-dismiss-${member.path}`} variant="ghost" size="sm" busy={dismissing} disabled={locked && !dismissing} onClick={onDismiss}>{GROUP_COPY.dismissClone}</Button>
      )}
      {member.dismissed && (
        <Button testId={`repositories-pending-try-again-${member.path}`} variant="ghost" size="sm" busy={retrying} disabled={locked && !retrying} onClick={onRetry}>{GROUP_COPY.tryAgain}</Button>
      )}
      {!member.problem && !member.dismissed && (
        <div style={{ display: 'flex', alignItems: 'center', gap: 6, flexShrink: 0 }}>
          <Spinner size={12} />
          <Label color={t.textTertiary} size={12} lineHeight={16}>{cloneProgressLabel(member.progress, compact)}</Label>
          <Button testId={`repositories-pending-cancel-${member.path}`} variant="ghost" size="sm" busy={cancelling} disabled={locked && !cancelling} onClick={onCancel}>{GROUP_COPY.cancelClone}</Button>
        </div>
      )}
    </div>
  )
}

function MemberRow({ member, state, primary, first, folder, local, atMinimum, onRemove, onLocate, onReveal, onOwnProject }: {
  member: ProjectMember
  state: MemberState | undefined
  primary: boolean
  first: boolean
  folder: string
  local: boolean
  atMinimum: boolean
  onRemove: () => void
  onLocate: () => void
  onReveal: () => void
  onOwnProject: () => void
}) {
  const t = useTheme()
  const c = useControls()
  const [hover, setHover] = useState(false)
  const [menuOpen, setMenuOpen] = useState(false)
  // An open menu is the innermost overlay: a press in it, or Escape, must not close the dialog.
  useEscapeLayer(menuOpen)
  const missing = (state?.status ?? member.status) !== 'ok'
  const sub = missing ? memberMissingLabel(folder) : remoteSlug(state?.remote_url) ?? member.path
  return (
    <div
      testId={`repositories-member-${member.path}`}
      onMouseEnter={() => setHover(true)}
      onMouseLeave={() => setHover(false)}
      style={{ display: 'flex', alignItems: 'center', gap: 10, minHeight: 50, paddingLeft: 12, paddingRight: 8, paddingTop: 7, paddingBottom: 7, ...(first ? {} : { borderTopWidth: 1, borderColor: t.borderLight }), ...(hover || menuOpen ? { backgroundColor: c.ink(0.03) } : {}) }}
    >
      <Icon source={missing ? N.alert : N.repo} size={16} color={missing ? t.warning : t.textSecondary} />
      <div style={{ display: 'flex', flexDirection: 'column', flexGrow: 1, minWidth: 0 }}>
        <div style={{ display: 'flex', alignItems: 'center', gap: 6, minWidth: 0 }}>
          <Label color={missing ? t.textSecondary : t.text} size={13} lineHeight={18} weight={500} truncate>{member.name}</Label>
          {primary && <Badge variant="info" size="sm">{GROUP_COPY.primary}</Badge>}
        </div>
        <Label color={missing ? t.warning : t.textTertiary} size={missing ? 12 : 11.5} lineHeight={16} font={missing ? undefined : FONT_MONO} truncate>{sub}</Label>
      </div>
      {missing ? (
        local && <Button testId={`repositories-locate-${member.path}`} variant="ghost" size="sm" onClick={onLocate}>{GROUP_COPY.locate}</Button>
      ) : state?.branch ? (
        <div style={{ display: 'flex', alignItems: 'center', gap: 4, flexShrink: 0, maxWidth: 150 }}>
          <Icon source={N.branch} size={12} color={t.textTertiary} />
          <Label color={t.textTertiary} size={12} lineHeight={16} font={state.detached ? FONT_MONO : undefined} truncate>{state.branch}</Label>
        </div>
      ) : null}
      <div style={{ display: 'flex', opacity: hover || menuOpen ? 1 : 0 }}>
        <Menu open={menuOpen} onOpenChange={setMenuOpen} priority={7} align="end" width={224} testId={`repositories-menu-${member.path}`} trigger={() => <IconButton tabIndex={-1} size="sm" icon={A.memberActions} label={`Actions for ${member.name}`} active={menuOpen} />}>
          {local && <MenuItem id="reveal" icon={N.folder} label={osLabels().reveal} disabled={missing} onSelect={onReveal} />}
          <MenuItem id="own" icon={N.plus} label={GROUP_COPY.addAsOwnProject} disabled={missing} onSelect={onOwnProject} />
          <MenuSeparator />
          <MenuItem id="remove" testId={`repositories-remove-${member.path}`} icon={N.x} label={GROUP_COPY.removeFromGroup} destructive={!atMinimum} disabled={atMinimum} description={atMinimum ? GROUP_COPY.minimumReason : undefined} onSelect={onRemove} />
        </Menu>
      </div>
    </div>
  )
}

/** "Add repositories to <project>" (sheet 3F): the group folder's repositories that aren't members, nothing ticked. */
function AddRepositories({ project, onDone }: { project: Project; onDone: () => void }) {
  const t = useTheme()
  const window = useWindowSize({ intervalMs: 250 })
  const { renderer } = useGpuix()
  const local = activeEnvironment().local
  const [client] = useState(() => { try { return projectClient(project.id) } catch { return null } })
  const members = (project.members ?? []).map((m) => m.path)
  const [candidates, setCandidates] = useState<RepoCandidate[]>([])
  const [includes, setIncludes] = useState<string[]>([])
  const [selected, setSelected] = useState<string[]>([])
  const [loading, setLoading] = useState(true)
  const [error, setError] = useState('')
  const [busy, setBusy] = useState(false)
  const [adding, setAdding] = useState(0)
  const folder = local ? tildify(project.path, homedir()) : project.path
  const group = folderName(project.path)

  useEffect(() => {
    if (!client) return
    let live = true
    client.call('projects.scan_repos', { path: project.path }).then(
      (result) => { if (live) setCandidates(orderCandidates(nonMembers(result.candidates, members))) },
      (e) => { if (live) setError(problemLine(e, { action: 'look for repositories' })) },
    ).finally(() => { if (live) setLoading(false) })
    return () => { live = false }
  }, [client, project.path])

  const addFolder = async () => {
    if (!client) return
    const picked = (await renderer?.promptForPaths?.({ directories: true, files: false, prompt: GROUP_COPY.addFolder.replace('…', '') }))?.[0]
    if (!picked) return
    const relative = relativeInside(project.path, picked)
    if (relative === null) return setError(GROUP_COPY.outsideFolderError(group))
    if (members.includes(relative)) return setError('')
    const include = [...includes, relative]
    try {
      const result = await client.call('projects.scan_repos', { path: project.path, include })
      const rejected = result.rejected?.find((r) => r.path === relative || r.path === picked)
      if (rejected) return setError(rejected.reason)
      setError('')
      setIncludes(include)
      const merged = mergeCandidates(candidates, nonMembers(result.candidates, members), [relative])
      setCandidates(merged)
      if (merged.find((c) => c.path === relative && isSelectable(c))) setSelected((prev) => (prev.includes(relative) ? prev : toggled(prev, relative)))
    } catch (e) { setError(problemLine(e, { action: 'add that folder' })) }
  }

  const submit = async () => {
    if (!selected.length || busy) return
    const next = orderMemberPaths([...members, ...selected])
    const invalid = memberSelectionError(next)
    if (invalid) return setError(invalid)
    setBusy(true); setAdding(selected.length); setError('')
    try { await updateGroup(project.id, { members: next }); onDone() } catch (e) { setError(problemLine(e, { action: 'save the repositories' })) } finally { setBusy(false); setAdding(0) }
  }

  const settledLine = candidates.length
    ? `${candidates.length} ${candidates.length === 1 ? 'repository' : 'repositories'} found`
    : `${GROUP_COPY.nothingFoundTitle(group)}. ${GROUP_COPY.nothingFoundBody}`

  return (
    <div onKeyDown={(e) => { if (e.key === 'enter' && isPrimary(e.modifiers)) void submit() }} style={{ display: 'flex', flexDirection: 'column', gap: 12, paddingLeft: 20, paddingRight: 20, paddingTop: 20, paddingBottom: 16 }}>
      <div role="status" aria-live="polite" aria-label={addRepositoriesSpoken({ error, action: adding ? { kind: 'adding', count: adding } : null, loading, settledLine })} style={{ position: 'absolute', left: 0, top: 0, width: 1, height: 1, opacity: 0, pointerEvents: 'none' }} />
      <div style={{ display: 'flex', flexDirection: 'column', gap: 4 }}>
        <Label color={t.text} size={17} lineHeight={22} weight={600}>{GROUP_COPY.addRepositoriesTitle(project.name)}</Label>
        <Label color={t.textSecondary} size={13} lineHeight={19}>{GROUP_COPY.addRepositoriesBody(folder)}</Label>
      </div>
      <div style={{ display: 'flex', flexDirection: 'column', gap: 8 }}>
        <ChecklistHeader selected={selected.length} total={loading ? null : candidates.length} />
        <Checklist testId="repositories-checklist" maxHeight={Math.max(128, Math.min(420, window.height - 400))} candidates={candidates} selected={selected} loading={loading} onToggle={(p) => setSelected(toggled(selected, p))} empty={{ title: GROUP_COPY.nothingFoundTitle(group), body: GROUP_COPY.nothingFoundBody }} />
        {local && <div style={{ display: 'flex' }}><Button testId="repositories-add-folder" variant="ghost" size="sm" icon={N.plus} onClick={() => void addFolder()}>{GROUP_COPY.addFolder}</Button></div>}
        {error && <Label color={t.red} size={12} lineHeight={17}>{error}</Label>}
      </div>
      <div style={{ display: 'flex', justifyContent: 'flex-end', gap: 8 }}>
        <Button testId="repositories-add-cancel" variant="secondary" onClick={onDone}>{GROUP_COPY.cancel}</Button>
        <Button testId="repositories-add-submit" variant="primary" kbd="⌘↵" busy={busy} disabled={!selected.length && !busy} onClick={() => void submit()}>{GROUP_COPY.addRepositoriesButton(Math.max(1, selected.length))}</Button>
      </div>
    </div>
  )
}
