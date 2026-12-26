// "Folders" (#997): the main project plus additional folders anywhere on the same machine, edited as one draft and saved
// once. Main is pinned first and can't be removed; it keeps the project's identity, icon and default working directory.
// "Add folders…" opens the system picker with several folders at once (or, when the platform has none, or the project is
// on another computer, the in-app browser over `projects.browse`, where checkboxes select and rows navigate).
// "Add a project…" picks existing projects on the same computer; only each main folder joins, never its own
// additional folders or chats, and the daemon refuses one that already reaches this project. Every batch
// is previewed by the daemon and lands in the draft with its problems shown; nothing is saved until Save, which sends the
// complete list with the revision the draft started from. Cancel drops the draft; a failed save keeps it.
import { useWindowSize } from '@gpuix/react'
import { homedir } from 'node:os'
import { useEffect, useMemo, useRef, useState } from 'react'
import {
  ACCESS_HINT,
  PLAIN_FOLDER_NOTE,
  accessLabel,
  addCandidates,
  addExistingProjects,
  aliasProblem,
  applyParams,
  draftChanged,
  draftFromProject,
  draftPaths,
  existingProjectChoices,
  moveRoot,
  relocateRoot,
  removeRoot,
  saveBlocker,
  setRootAccess,
  setRootAlias,
  supportsLocateMain,
  supportsProjectRoots,
  supportsProjectRootsExistingProject,
  supportsProjectRootsLocate,
  withIssues,
  writableCount,
  type DraftRoot,
  type RootsDraft,
} from '../../../../packages/koko-client/src/projectRoots.ts'
import { RpcCallError } from '../../../../packages/koko-client/src/client.ts'
import type { Project, ProjectsBrowseResult, RootAccess, RootIssue } from '../../../../packages/koko-client/src/types.ts'
import { PROJECT_ROOTS_MAX, codes } from '../../../../packages/koko-client/src/types.ts'
import { Badge } from '../kit/Badge.tsx'
import { Button } from '../kit/Button.tsx'
import { Checkbox } from '../kit/Checkbox.tsx'
import { RADIUS, useControls } from '../kit/controls.ts'
import { TextField } from '../kit/Field.tsx'
import { IconButton } from '../kit/IconButton.tsx'
import { Segmented } from '../kit/Segmented.tsx'
import { Spinner } from '../kit/Spinner.tsx'
import { Icon } from '../icons.tsx'
import { A } from '../motion/actionGlyphs.ts'
import { Rise } from '../motion/kit.tsx'
import { N } from '../nav/glyphs.ts'
import { Dialog, DialogHeader } from '../nav/overlay.tsx'
import { isPrimary } from '../platform/keys.ts'
import { pickFolderDialog, pickFoldersDialog } from '../platform/os.ts'
import { problemLine } from '../problems/describe.ts'
import { activeEnvironment } from '../shell/environment.ts'
import { machineOfProjectId, projectClient, useApp } from '../state.ts'
import { FONT_MONO } from '../theme.ts'
import { FOLDERS_BROWSER_EMPTY, FOLDERS_BROWSER_TRUNCATED, foldersBrowserSpoken } from './foldersBrowserSpoken.ts'
import { Label, useTheme } from '../ui.tsx'
import { foldersSpoken } from './foldersSpoken.ts'
import { tildify } from '../groups/model.ts'

const ACCESS_OPTIONS = [
  { value: 'read_only', label: accessLabel('read_only') },
  { value: 'read_write', label: accessLabel('read_write') },
] as const

/** Case is folded when comparing picks on the platforms whose volumes usually ignore it. */
const FOLD_CASE = process.platform === 'win32' || process.platform === 'darwin'

export function Folders({ projectId, initialPaths, close }: { projectId: string; initialPaths?: string[]; close: () => void }) {
  const project = useApp((s) => s.projects.find((p) => p.id === projectId))
  useEffect(() => { if (!project) close() }, [project])
  if (!project) return null
  return (
    <Dialog onClose={close} width={600} testId="folders">
      <FoldersBody project={project} initialPaths={initialPaths} close={close} />
    </Dialog>
  )
}

function FoldersBody({ project, initialPaths, close }: { project: Project; initialPaths?: string[]; close: () => void }) {
  const t = useTheme()
  const window = useWindowSize({ intervalMs: 250 })
  const local = activeEnvironment().local
  // The draft belongs to one machine: a reconnect to another never receives it.
  const hostId = machineOfProjectId(project.id) ?? 'local'
  const [client] = useState(() => { try { return projectClient(project.id) } catch { return null } })
  const supported = supportsProjectRoots(client?.info?.features)
  const canLocate = supportsProjectRootsLocate(client?.info?.features)
  const canLocateMain = supportsLocateMain(client?.info?.features)
  const [mainMissing, setMainMissing] = useState(false)
  const canAddProject = supportsProjectRootsExistingProject(client?.info?.features)
  const allProjects = useApp((s) => s.projects)
  const [draft, setDraft] = useState<RootsDraft>(() => draftFromProject(project, hostId))
  const [mode, setMode] = useState<'list' | 'browse' | 'projects'>('list')
  const [locateKey, setLocateKey] = useState<string | null>(null)
  const [busy, setBusy] = useState<'adding' | 'saving' | null>(null)
  const [action, setAction] = useState<string | null>(null)
  const [error, setError] = useState('')
  const [stale, setStale] = useState(false)
  // A preview that returns after the dialog moved on (closed, reloaded) must not write into the newer draft.
  const generation = useRef(0)

  const main = local ? tildify(project.path, homedir()) : project.path
  const changed = draftChanged(draft)
  const blocker = saveBlocker(draft)
  const folders = draft.rows.length + 1
  const writable = writableCount(draft) + 1

  const preview = async (paths: string[]) => {
    if (!client || !paths.length) return
    const ticket = ++generation.current
    setBusy('adding'); setAction(`Checking the picked folder${paths.length === 1 ? '' : 's'}.`); setError('')
    try {
      const result = await client.call('projects.roots.preview', { project_id: project.id, paths, draft: draftPaths(draft) })
      if (ticket !== generation.current) return
      setDraft((current) => addCandidates(current, { hostId, projectId: project.id }, result.candidates, FOLD_CASE))
    } catch (e) {
      if (ticket === generation.current) setError(problemLine(e, { action: 'check those folders' }))
    } finally {
      if (ticket === generation.current) { setBusy(null); setAction(null) }
    }
  }

  const previewProjects = async (picks: Project[]) => {
    if (!client || !picks.length) return
    const ticket = ++generation.current
    setBusy('adding'); setAction(`Checking the picked project${picks.length === 1 ? '' : 's'}.`); setError('')
    try {
      const result = await client.call('projects.roots.preview', { project_id: project.id, paths: picks.map((pick) => pick.path), draft: draftPaths(draft) })
      if (ticket !== generation.current) return
      const zipped = picks.flatMap((pick, index) => (result.candidates[index] ? [{ project: pick, candidate: result.candidates[index] }] : []))
      setDraft((current) => addExistingProjects(current, { hostId, projectId: project.id }, zipped, FOLD_CASE))
    } catch (e) {
      if (ticket === generation.current) setError(problemLine(e, { action: 'check those projects' }))
    } finally {
      if (ticket === generation.current) { setBusy(null); setAction(null) }
    }
  }

  const previewLocate = async (key: string, path: string) => {
    if (!client) return
    const ticket = ++generation.current
    setBusy('adding'); setAction(`Checking the new home for ${draft.rows.find((row) => row.key === key)?.alias ?? 'the folder'}.`); setError('')
    try {
      const others = draft.rows.filter((row) => row.key !== key && !row.problem).map((row) => row.path)
      const result = await client.call('projects.roots.preview', { project_id: project.id, paths: [path], draft: others })
      if (ticket !== generation.current) return
      const candidate = result.candidates[0]
      if (candidate) setDraft((current) => relocateRoot(current, key, candidate))
    } catch (e) {
      if (ticket === generation.current) setError(problemLine(e, { action: 'check that folder' }))
    } finally {
      if (ticket === generation.current) { setBusy(null); setAction(null) }
    }
  }

  const locate = async (row: DraftRoot) => {
    if (busy) return
    if (!local) { setLocateKey(row.key); return setMode('browse') }
    try {
      const path = await pickFolderDialog()
      if (path) await previewLocate(row.key, path)
    } catch { setLocateKey(row.key); setMode('browse') }
  }

  // Ask the daemon whether the main folder is still there; only it can see the host's disk.
  useEffect(() => {
    if (!client || !supported) return
    const ticket = ++generation.current
    client.call('projects.roots.preview', { project_id: project.id, paths: [], draft: draftPaths(draft) }).then(
      (result) => { if (ticket === generation.current) setMainMissing(!!result.main_missing) },
      () => {},
    )
    // Folders picked with the new project land in the draft for review; Save is still the only write.
    if (initialPaths?.length && supported) void preview(initialPaths)
    // Once, when the dialog opens; later previews carry their own answers.
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [])

  const locateMainPath = async (path: string) => {
    if (!client) return
    const ticket = ++generation.current
    setBusy('adding'); setAction('Locating the main folder.'); setError('')
    try {
      await client.call('projects.locate_main', { project_id: project.id, path, draft: draftPaths(draft) })
      if (ticket === generation.current) setMainMissing(false)
    } catch (e) {
      if (ticket === generation.current) setError(problemLine(e, { action: 'locate the main folder' }))
    } finally {
      if (ticket === generation.current) { setBusy(null); setAction(null) }
    }
  }

  const locateMain = async () => {
    if (busy) return
    if (!local) { setLocateKey('main'); return setMode('browse') }
    try {
      const path = await pickFolderDialog()
      if (path) await locateMainPath(path)
    } catch { setLocateKey('main'); setMode('browse') }
  }

  const addFolders = async () => {
    if (busy) return
    // Another computer's folders are only reachable through its own browser.
    if (!local) return setMode('browse')
    try {
      const pick = await pickFoldersDialog()
      if (pick.kind === 'picked') await preview(pick.paths)
      else if (pick.kind === 'unsupported') setMode('browse')
    } catch (e) { setError(problemLine(e, { action: 'choose folders' })) }
  }

  const reload = () => {
    generation.current++
    setDraft(draftFromProject(project, hostId))
    setStale(false); setError('')
  }

  const save = async () => {
    if (!client || busy || blocker || !changed) return
    const ticket = ++generation.current
    setBusy('saving'); setAction('Saving the folders.'); setError(''); setStale(false)
    try {
      await client.call('projects.roots.apply', applyParams(draft))
      if (ticket === generation.current) close()
    } catch (e) {
      if (ticket !== generation.current) return
      if (e instanceof RpcCallError && e.code === codes.CONFLICT) {
        setStale(true)
      } else {
        const issues = e instanceof RpcCallError ? ((e.data as { problems?: RootIssue[] } | null)?.problems ?? null) : null
        if (issues?.length) setDraft((current) => withIssues(current, issues))
        setError(problemLine(e, { action: 'save the folders' }))
      }
    } finally {
      if (ticket === generation.current) { setBusy(null); setAction(null) }
    }
  }

  useEffect(() => () => { generation.current++ }, [])

  const announcer = (
    <div role="status" aria-live="polite" aria-label={foldersSpoken({ action, blocker: changed ? blocker : null })} style={{ position: 'absolute', left: 0, top: 0, width: 1, height: 1, opacity: 0, pointerEvents: 'none' }} />
  )

  if (mode === 'projects') {
    const sameMachine = allProjects.filter((choice) => (machineOfProjectId(choice.id) ?? 'local') === hostId)
    return (
      <>
        {announcer}
        <ProjectPicker
          project={project}
          choices={existingProjectChoices(sameMachine, project, draft, FOLD_CASE)}
          local={local}
          onCancel={() => setMode('list')}
          onAdd={(picks) => { setMode('list'); void previewProjects(picks) }}
        />
      </>
    )
  }

  if (mode === 'browse' && client) {
    return (
      <>
        {announcer}
        <FolderBrowser
          project={project}
          already={draft.rows.map((row) => row.path)}
          client={client}
          locateAlias={locateKey === 'main' ? project.name : locateKey ? draft.rows.find((row) => row.key === locateKey)?.alias : undefined}
          onCancel={() => { setLocateKey(null); setMode('list') }}
          onAdd={(paths) => {
            setMode('list')
            if (locateKey === 'main' && paths[0]) { setLocateKey(null); void locateMainPath(paths[0]) }
            else if (locateKey && paths[0]) { const key = locateKey; setLocateKey(null); void previewLocate(key, paths[0]) }
            else void preview(paths)
          }}
        />
      </>
    )
  }

  return (
    <>
      {announcer}
      <div onKeyDown={(e) => { if (e.key === 'enter' && isPrimary(e.modifiers)) void save() }}>
      <DialogHeader title="Folders" description={`${project.name} · ${folders} ${folders === 1 ? 'folder' : 'folders'} · ${writable} writable`} onClose={close} />
      <div style={{ display: 'flex', flexDirection: 'column', gap: 12, paddingLeft: 16, paddingRight: 16, paddingBottom: 16, paddingTop: 4 }}>
        {!supported && (
          <Label color={t.textSecondary} size={13} lineHeight={19}>
            Update Koko on this computer to add folders from other locations. This project keeps working as it is.
          </Label>
        )}
        <div testId="folders-list" role="list" aria-label="Project folders" style={{ display: 'flex', flexDirection: 'column', borderRadius: RADIUS.lg, borderWidth: 1, borderColor: t.borderLight, overflowY: 'scroll', maxHeight: Math.max(180, Math.min(460, window.height - 300)) }}>
          <MainRow name={project.name} path={main} isGit={project.is_git} missing={mainMissing} onLocate={canLocateMain && mainMissing ? () => void locateMain() : undefined} />
          {draft.rows.length === 0 && (
            <div testId="folders-empty" style={{ display: 'flex', flexDirection: 'column', gap: 2, paddingLeft: 38, paddingRight: 16, paddingTop: 10, paddingBottom: 12, borderTopWidth: 1, borderColor: t.borderLight }}>
              <Label color={t.textSecondary} size={12.5} lineHeight={18}>Add Git checkouts or plain folders from anywhere on this computer.</Label>
              <Label color={t.textTertiary} size={12} lineHeight={17}>One chat can then read and change them together. Plain folders start read-only.</Label>
            </div>
          )}
          {draft.rows.map((row, index) => (
            <Rise key={row.key} play={!row.id} kind="row">
              <FolderRow
                row={row}
                local={local}
                first={index === 0}
                last={index === draft.rows.length - 1}
                aliasError={aliasProblem(draft, row.key)}
                onAlias={(alias) => setDraft((d) => setRootAlias(d, row.key, alias))}
                onAccess={(access) => setDraft((d) => setRootAccess(d, row.key, access))}
                onMove={(by) => setDraft((d) => moveRoot(d, row.key, by))}
                onRemove={() => setDraft((d) => removeRoot(d, row.key))}
                onLocate={canLocate && row.missing && !row.problem ? () => void locate(row) : undefined}
              />
            </Rise>
          ))}
        </div>
        <div style={{ display: 'flex', alignItems: 'center', gap: 8 }}>
          <Button testId="folders-add" variant="ghost" size="sm" icon={N.folderAdd} motion="folderAdd" busy={busy === 'adding'} disabled={!supported || draft.rows.length >= PROJECT_ROOTS_MAX} onClick={() => void addFolders()}>
            Add folders…
          </Button>
          {local && supported && (
            <Button testId="folders-browse" variant="ghost" size="sm" icon={A.browseFolders} motion="browseFolders" disabled={!!busy} onClick={() => setMode('browse')}>
              Browse in Koko
            </Button>
          )}
          {supported && canAddProject && (
            <Button testId="folders-add-project" variant="ghost" size="sm" disabled={!!busy || draft.rows.length >= PROJECT_ROOTS_MAX} onClick={() => setMode('projects')}>
              Add a project…
            </Button>
          )}
          <div style={{ flexGrow: 1 }} />
          {busy === 'adding' && <Spinner size={12} />}
        </div>
        {stale && (
          <div testId="folders-stale" role="alert" style={{ display: 'flex', alignItems: 'center', gap: 8, minHeight: 36, paddingLeft: 12, paddingRight: 4, borderRadius: RADIUS.md, borderWidth: 1, borderColor: t.borderLight }}>
            <Icon source={N.alert} size={14} color={t.warning} />
            <Label color={t.text} size={13} lineHeight={18} style={{ flexGrow: 1 }}>The folders changed in another window. Reload to see them; your edits here are discarded.</Label>
            <Button testId="folders-reload" variant="ghost" size="sm" onClick={reload}>Reload</Button>
          </div>
        )}
        {error && <div testId="folders-error" role="alert"><Label color={t.red} size={12} lineHeight={17}>{error}</Label></div>}
        <Label color={t.textTertiary} size={12} lineHeight={17}>
          Folders stay where they are; removing one never deletes files. Chats that already started keep the folders they started with.
        </Label>
        <div style={{ display: 'flex', alignItems: 'center', justifyContent: 'flex-end', gap: 8, paddingTop: 4 }}>
          {blocker && changed && <Label color={t.textSecondary} size={12} lineHeight={16} style={{ flexGrow: 1 }}>{blocker}</Label>}
          <Button testId="folders-cancel" variant="secondary" onClick={close}>Cancel</Button>
          <Button testId="folders-save" variant="primary" kbd="⌘↵" busy={busy === 'saving'} disabled={!supported || !changed || !!blocker || busy === 'adding'} onClick={() => void save()}>
            Save
          </Button>
        </div>
      </div>
      </div>
    </>
  )
}

const rowStyle = (t: ReturnType<typeof useTheme>, topBorder: boolean) => ({
  display: 'flex', alignItems: 'center', gap: 10, minHeight: 52, paddingLeft: 12, paddingRight: 8, paddingTop: 8, paddingBottom: 8,
  ...(topBorder ? { borderTopWidth: 1, borderColor: t.borderLight } : {}),
}) as const

/** Main: pinned, not removable, always read and write. Its icon and name are the project's everywhere. */
function MainRow({ name, path, isGit, missing, onLocate }: { name: string; path: string; isGit: boolean; missing: boolean; onLocate?: () => void }) {
  const t = useTheme()
  return (
    <div testId="folders-main" role="listitem" aria-label={`${name}, main folder, ${path}${missing ? ', missing on this computer' : ''}`} style={missing ? { ...rowStyle(t, false), alignItems: 'flex-start' } : rowStyle(t, false)}>
      <div style={missing ? { paddingTop: 6 } : undefined}>
        <Icon source={missing ? N.alert : isGit ? N.repo : N.folder} size={16} color={missing ? t.warning : t.textSecondary} />
      </div>
      <div style={{ display: 'flex', flexDirection: 'column', flexGrow: 1, minWidth: 0 }}>
        <div style={{ display: 'flex', alignItems: 'center', gap: 6, minWidth: 0 }}>
          <Label color={t.text} size={13} lineHeight={18} weight={500} truncate>{name}</Label>
          <Badge variant="info" size="sm">Main</Badge>
        </div>
        <Label color={t.textTertiary} size={11.5} lineHeight={16} font={FONT_MONO} truncate>{path}</Label>
        {missing && <Label color={t.warning} size={12} lineHeight={16}>{onLocate ? 'Missing on this computer. Locate its new home.' : 'Missing on this computer. Restore the folder and reopen.'}</Label>}
      </div>
      <div style={missing ? { paddingTop: 2 } : undefined}>
        {onLocate ? (
          <Button testId="folders-locate-main" variant="ghost" size="sm" onClick={onLocate}>Locate…</Button>
        ) : (
          <Label color={t.textTertiary} size={12} lineHeight={16}>{accessLabel('read_write')}</Label>
        )}
      </div>
    </div>
  )
}

function FolderRow({ row, local, first, last, aliasError, onAlias, onAccess, onMove, onRemove, onLocate }: {
  row: DraftRoot
  local: boolean
  first: boolean
  last: boolean
  aliasError: string | null
  onAlias: (alias: string) => void
  onAccess: (access: RootAccess) => void
  onMove: (by: -1 | 1) => void
  onRemove: () => void
  onLocate?: () => void
}) {
  const t = useTheme()
  const c = useControls()
  const [hover, setHover] = useState(false)
  const [focused, setFocused] = useState(false)
  // Order controls appear with the pointer or keyboard focus, as in Repositories; Remove and access stay visible.
  const showOrder = hover || focused
  const path = local ? tildify(row.path, homedir()) : row.path
  const flagged = !!row.problem || row.missing
  const sub = row.problem?.message ?? (row.missing ? (onLocate ? 'Missing on this computer. Locate its new home, or remove it.' : 'Missing on this computer. Remove it, or restore the folder and reopen.') : null)
  return (
    <div
      testId={`folders-row-${row.alias}`}
      role="listitem"
      aria-label={`${row.alias}, ${row.isGit ? 'Git repository' : 'folder'}, ${accessLabel(row.access)}, ${row.path}`}
      onMouseEnter={() => setHover(true)}
      onMouseLeave={() => setHover(false)}
      style={{ ...rowStyle(t, true), alignItems: 'flex-start', ...(hover ? { backgroundColor: c.ink(0.03) } : {}) }}
    >
      <div style={{ paddingTop: 6 }}>
        <Icon source={flagged ? N.alert : row.isGit ? N.repo : N.folder} size={16} color={flagged ? t.warning : t.textSecondary} />
      </div>
      <div style={{ display: 'flex', flexDirection: 'column', gap: 3, flexGrow: 1, minWidth: 0 }}>
        <div style={{ display: 'flex', alignItems: 'center', gap: 6, minWidth: 0 }}>
          <TextField label={`Name for ${row.path}`} value={row.alias} onChange={onAlias} size="sm" bare invalid={!!aliasError} testId={`folders-alias-${row.key}`} width={180} />
          {row.isGit && row.branch && (
            <div style={{ display: 'flex', alignItems: 'center', gap: 4, minWidth: 0, maxWidth: 140 }}>
              <Icon source={N.branch} size={12} color={t.textTertiary} />
              <Label color={t.textTertiary} size={12} lineHeight={16} truncate>{row.branch}</Label>
            </div>
          )}
          {!row.isGit && <Badge variant="outline" size="sm">Folder</Badge>}
        </div>
        <Label color={t.textTertiary} size={11.5} lineHeight={16} font={FONT_MONO} truncate>{path}</Label>
        {row.gitTopLevel && !flagged && <Label color={t.textTertiary} size={11.5} lineHeight={16} truncate>{`Inside the checkout at ${row.gitTopLevel}; only this folder is included.`}</Label>}
        {aliasError && <Label color={t.red} size={12} lineHeight={16}>{aliasError}</Label>}
        {sub && <Label color={row.problem ? t.red : t.warning} size={12} lineHeight={16}>{sub}</Label>}
        {!row.isGit && !flagged && row.access === 'read_write' && <Label color={t.textTertiary} size={12} lineHeight={16}>{PLAIN_FOLDER_NOTE}</Label>}
      </div>
      <div style={{ display: 'flex', alignItems: 'center', gap: 4, flexShrink: 0, paddingTop: 2 }}>
        {onLocate && (
          <Button testId={`folders-locate-${row.key}`} variant="ghost" size="sm" onClick={onLocate}>Locate…</Button>
        )}
        {!row.problem && (
          <Segmented
            aria-label={`Access for ${row.alias}. ${ACCESS_HINT[row.access]}`}
            size="sm"
            tone="neutral"
            value={row.access}
            options={ACCESS_OPTIONS}
            onChange={(value) => onAccess(value as RootAccess)}
            testId={`folders-access-${row.key}`}
          />
        )}
        <div style={{ display: 'flex', gap: 2, opacity: showOrder ? 1 : 0 }}>
          <IconButton size="sm" icon={A.moveUp} motion="moveUp" label={`Move ${row.alias} up`} disabled={first} onClick={() => onMove(-1)} onFocus={() => setFocused(true)} onBlur={() => setFocused(false)} />
          <IconButton size="sm" icon={A.moveDown} motion="moveDown" label={`Move ${row.alias} down`} disabled={last} onClick={() => onMove(1)} onFocus={() => setFocused(true)} onBlur={() => setFocused(false)} />
        </div>
        <IconButton size="sm" icon={A.remove} motion="remove" label={`Remove ${row.alias} from the project`} onClick={onRemove} testId={`folders-remove-${row.key}`} />
      </div>
    </div>
  )
}

/**
 * The in-app checkbox browser over the target computer's `projects.browse`: tap a checkbox to select, tap the row to open
 * it. Selections persist across folders and drives; "Add N folders" previews them all at once. Used for other computers
 * and wherever the system picker can't return several folders.
 */
function FolderBrowser({ project, already, client, locateAlias, onCancel, onAdd }: {
  project: Project
  already: string[]
  client: NonNullable<ReturnType<typeof projectClient>>
  locateAlias?: string
  onCancel: () => void
  onAdd: (paths: string[]) => void
}) {
  const t = useTheme()
  const c = useControls()
  const window = useWindowSize({ intervalMs: 250 })
  const [at, setAt] = useState<string | null>(null)
  const [listing, setListing] = useState<ProjectsBrowseResult | null>(null)
  const [selected, setSelected] = useState<string[]>([])
  const [error, setError] = useState('')
  const [loading, setLoading] = useState(true)
  const [typed, setTyped] = useState('')
  const known = useMemo(() => new Set([...already, project.path]), [already, project.path])

  useEffect(() => {
    let live = true
    setError('')
    setLoading(true)
    client.call('projects.browse', at ? { path: at } : {}).then(
      (result) => { if (live) { setListing(result); setTyped(result.path); setLoading(false) } },
      (e) => { if (live) { setError(problemLine(e, { action: 'open that folder' })); setLoading(false) } },
    )
    return () => { live = false }
  }, [client, at])

  const spoken = foldersBrowserSpoken({
    loading,
    failed: !!error,
    listing: listing ? { path: listing.path, count: listing.directories.length, hasMore: !!listing.has_more } : null,
  })

  const toggle = (path: string) => setSelected((prev) => (prev.includes(path) ? prev.filter((p) => p !== path) : [...prev, path]))
  const count = selected.length

  return (
    <div onKeyDown={(e) => { if (e.key === 'enter' && isPrimary(e.modifiers) && count) onAdd(selected) }} style={{ display: 'flex', flexDirection: 'column', gap: 12, padding: 16 }}>
      <div style={{ display: 'flex', flexDirection: 'column', gap: 4 }}>
        <Label color={t.text} size={17} lineHeight={22} weight={600}>{locateAlias ? `Locate ${locateAlias}` : `Add folders to ${project.name}`}</Label>
        <Label color={t.textSecondary} size={13} lineHeight={19}>{locateAlias ? 'Tick the folder in its new home. Its name and access stay the same.' : 'Tick the folders to add. Open a folder to look inside it; ticks stay while you move around.'}</Label>
      </div>
      <div style={{ display: 'flex', alignItems: 'center', gap: 6 }}>
        <IconButton size="sm" icon={A.parentFolder} motion="parentFolder" label="Parent folder" disabled={!listing?.parent} onClick={() => listing?.parent && setAt(listing.parent)} />
        <TextField label="Folder path" value={typed} onChange={setTyped} size="sm" mono onSubmit={() => setAt(typed.trim() || null)} testId="folders-browse-path" style={{ flexGrow: 1 }} />
        <IconButton size="sm" icon={A.homeFolder} motion="homeFolder" label="Home folder" onClick={() => setAt(null)} />
      </div>
      <div testId="folders-browse-announcer" role="status" aria-live="polite" aria-label={spoken} style={{ position: 'absolute', left: 0, top: 0, width: 1, height: 1, opacity: 0, pointerEvents: 'none' }} />
      <div testId="folders-browse-list" role="list" aria-label={listing ? `Folders in ${listing.path}` : 'Loading folders'} style={{ display: 'flex', flexDirection: 'column', gap: 2, padding: 4, borderRadius: RADIUS.lg, borderWidth: 1, borderColor: t.borderLight, backgroundColor: c.ink(0.015), overflowY: 'scroll', height: Math.max(180, Math.min(380, window.height - 340)) }}>
        {!listing && !error && <div style={{ display: 'flex', justifyContent: 'center', paddingTop: 24 }}><Spinner size={14} /></div>}
        {listing?.directories.length === 0 && <Label color={t.textTertiary} size={12} lineHeight={17} style={{ padding: 12 }}>{FOLDERS_BROWSER_EMPTY}</Label>}
        {listing?.directories.map((dir) => {
          const taken = known.has(dir.path)
          const checked = selected.includes(dir.path)
          return (
            <div key={dir.path} role="listitem" testId={`folders-browse-${dir.name}`} style={{ display: 'flex', alignItems: 'center', gap: 10, height: 32, paddingLeft: 8, paddingRight: 8, borderRadius: RADIUS.md, ...(checked ? { backgroundColor: c.ink(0.04) } : {}) }}>
              <Checkbox checked={checked || taken} disabled={taken} onCheckedChange={() => toggle(dir.path)} aria-label={taken ? `${dir.name} is already in the project` : `Select ${dir.name}`} testId={`folders-browse-check-${dir.name}`} />
              <div role="button" tabIndex={0} aria-label={`Open ${dir.name}`} onClick={() => setAt(dir.path)} onKeyDown={(e) => { if (e.key === 'enter' || e.key === 'space') setAt(dir.path) }} style={{ display: 'flex', alignItems: 'center', gap: 8, flexGrow: 1, minWidth: 0, height: 32, cursor: 'pointer' }}>
                <Icon source={N.folder} size={14} color={t.textSecondary} />
                <Label color={taken ? t.textTertiary : t.text} size={13} lineHeight={18} truncate style={{ flexGrow: 1 }}>{dir.name}</Label>
                {taken && <Label color={t.textTertiary} size={12} lineHeight={16}>In project</Label>}
                <Icon source={N.chevronRight} size={12} color={t.textTertiary} />
              </div>
            </div>
          )
        })}
        {listing?.has_more && <Label color={t.textTertiary} size={12} lineHeight={17} style={{ padding: 8 }}>{FOLDERS_BROWSER_TRUNCATED}</Label>}
      </div>
      {count > 0 && (
        <div testId="folders-browse-selected" aria-live="polite">
          <Label color={t.textSecondary} size={12} lineHeight={17} truncate>
            {`${count} selected: ${selected.map((p) => p.split(/[\\/]/).filter(Boolean).pop() ?? p).join(', ')}`}
          </Label>
        </div>
      )}
      {error && <div testId="folders-browse-error" role="alert"><Label color={t.red} size={12} lineHeight={17}>{error}</Label></div>}
      <div style={{ display: 'flex', justifyContent: 'flex-end', gap: 8 }}>
        <Button testId="folders-browse-cancel" variant="secondary" onClick={onCancel}>Back</Button>
        <Button testId="folders-browse-add" variant="primary" kbd="⌘↵" disabled={locateAlias ? count !== 1 : !count} onClick={() => onAdd(selected)}>
          {locateAlias ? 'Use this folder' : count ? `Add ${count} ${count === 1 ? 'folder' : 'folders'}` : 'Add folders'}
        </Button>
      </div>
    </div>
  )
}

/**
 * Existing projects on the same computer, ticked in one batch like the folder browser. Only each
 * project's main folder joins; its own folders, chats and settings stay its own. A project that
 * already reaches this one comes back from preview as a problem row, so the refusal is visible.
 */
function ProjectPicker({ project, choices, local, onCancel, onAdd }: {
  project: Project
  choices: Project[]
  local: boolean
  onCancel: () => void
  onAdd: (picks: Project[]) => void
}) {
  const t = useTheme()
  const c = useControls()
  const window = useWindowSize({ intervalMs: 250 })
  const [selected, setSelected] = useState<string[]>([])
  const toggle = (id: string) => setSelected((prev) => (prev.includes(id) ? prev.filter((p) => p !== id) : [...prev, id]))
  const picks = choices.filter((choice) => selected.includes(choice.id))
  const count = picks.length

  return (
    <div onKeyDown={(e) => { if (e.key === 'enter' && isPrimary(e.modifiers) && count) onAdd(picks) }} style={{ display: 'flex', flexDirection: 'column', gap: 12, padding: 16 }}>
      <div style={{ display: 'flex', flexDirection: 'column', gap: 4 }}>
        <Label color={t.text} size={17} lineHeight={22} weight={600}>{`Add a project to ${project.name}`}</Label>
        <Label color={t.textSecondary} size={13} lineHeight={19}>Tick the projects to add. Only each main folder joins; its other folders and chats stay its own.</Label>
      </div>
      <div testId="folders-projects-list" role="list" aria-label="Projects on this computer" style={{ display: 'flex', flexDirection: 'column', gap: 2, padding: 4, borderRadius: RADIUS.lg, borderWidth: 1, borderColor: t.borderLight, backgroundColor: c.ink(0.015), overflowY: 'scroll', height: Math.max(180, Math.min(380, window.height - 340)) }}>
        {choices.length === 0 && <Label color={t.textTertiary} size={12} lineHeight={17} style={{ padding: 12 }}>No other projects on this computer can be added.</Label>}
        {choices.map((choice) => {
          const checked = selected.includes(choice.id)
          const path = local ? tildify(choice.path, homedir()) : choice.path
          return (
            <div key={choice.id} role="listitem" testId={`folders-project-${choice.name}`} style={{ display: 'flex', alignItems: 'center', gap: 10, minHeight: 44, paddingLeft: 8, paddingRight: 8, paddingTop: 4, paddingBottom: 4, borderRadius: RADIUS.md, ...(checked ? { backgroundColor: c.ink(0.04) } : {}) }}>
              <Checkbox checked={checked} onCheckedChange={() => toggle(choice.id)} aria-label={`Select ${choice.name}`} testId={`folders-project-check-${choice.name}`} />
              <div role="button" tabIndex={0} aria-label={`Select ${choice.name}`} aria-pressed={checked} onClick={() => toggle(choice.id)} onKeyDown={(e) => { if (e.key === 'enter' || e.key === 'space') toggle(choice.id) }} style={{ display: 'flex', alignItems: 'center', gap: 8, flexGrow: 1, minWidth: 0, cursor: 'pointer' }}>
                <Icon source={choice.is_git ? N.repo : N.folder} size={14} color={t.textSecondary} />
                <div style={{ display: 'flex', flexDirection: 'column', flexGrow: 1, minWidth: 0 }}>
                  <Label color={t.text} size={13} lineHeight={18} truncate>{choice.name}</Label>
                  <Label color={t.textTertiary} size={11.5} lineHeight={16} font={FONT_MONO} truncate>{path}</Label>
                </div>
                {!choice.is_git && <Badge variant="outline" size="sm">Folder</Badge>}
              </div>
            </div>
          )
        })}
      </div>
      {count > 0 && (
        <div testId="folders-projects-selected" aria-live="polite">
          <Label color={t.textSecondary} size={12} lineHeight={17} truncate>
            {`${count} selected: ${picks.map((pick) => pick.name).join(', ')}`}
          </Label>
        </div>
      )}
      <div style={{ display: 'flex', justifyContent: 'flex-end', gap: 8 }}>
        <Button testId="folders-projects-cancel" variant="secondary" onClick={onCancel}>Back</Button>
        <Button testId="folders-projects-add" variant="primary" kbd="⌘↵" disabled={!count} onClick={() => onAdd(picks)}>
          {count ? `Add ${count} ${count === 1 ? 'project' : 'projects'}` : 'Add projects'}
        </Button>
      </div>
    </div>
  )
}
