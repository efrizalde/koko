import { useEffect, useState } from 'react'
import type { BranchInfo, ProjectsScanReposResult, Thread } from '../../../../packages/koko-client/src/types.ts'
import { foldSearchText, matchFoldedSearchText, prepareSearchQuery } from '../../../../packages/koko-client/src/searchText.ts'
import { openWeb } from '../dock/Diff.tsx'
import { remoteSlug } from '../groups/model.ts'
import { Icon } from '../icons.tsx'
import { TextField } from '../kit/Field.tsx'
import { IconButton } from '../kit/IconButton.tsx'
import { N } from '../nav/glyphs.ts'
import { Menu, MenuItem, MenuLabel, MenuSeparator, Tip } from '../nav/overlay.tsx'
import { toastProblem } from '../problems/toast.ts'
import { load, save } from '../shell/persist.ts'
import { callThread, ownProjectId } from '../state.ts'
import { useTheme } from '../ui.tsx'
import { DetailRow, EmptyDetail } from './detailParts.tsx'
import { branchChoicesSpoken } from './branchChoicesSpoken.ts'
import { repositoriesSpoken } from './repositoriesSpoken.ts'
import { A } from '../motion/actionGlyphs.ts'

interface Props { thread: Thread; machineId?: string; runGit: (argv: string[]) => void; writable: boolean }

export function BranchChoices({ thread, machineId, rootId, onSwitch, writable, unsupported }: Omit<Props, 'runGit'> & { rootId?: string; onSwitch: (branch: string, create: boolean) => void; unsupported?: boolean }) {
  const [branches, setBranches] = useState<BranchInfo[]>([])
  const [loaded, setLoaded] = useState(false)
  const [failed, setFailed] = useState(false)
  const [name, setName] = useState('')
  useEffect(() => {
    let closed = false
    void callThread(thread.id, 'git.branches', { project_id: ownProjectId(thread), ...(rootId ? { thread_id: thread.id, root_id: rootId } : {}), include_remote: true }, machineId).then(result => {
      if (!closed) { setBranches(result.branches.filter(b => !b.is_current)); setLoaded(true) }
    }, e => { if (!closed) { setFailed(true); toastProblem(e, { action: 'list branches' }) } })
    return () => { closed = true }
  }, [thread.id, thread.project_id, machineId, rootId])
  const query = name.trim()
  const needle = prepareSearchQuery(query)
  const matches = branches.filter(branch => !needle.folded
    || matchFoldedSearchText(foldSearchText(branch.name), branch.name.normalize('NFC').toLowerCase(), needle) !== null)
  const canCreate = !!query && !query.startsWith('-') && !branches.some(b => b.name === query)
  const spoken = branchChoicesSpoken({ query, matches: matches.length, loaded, failed, canCreate })
  return <>
    <MenuSeparator />
    <MenuLabel>{writable ? 'Switch branch in this checkout' : unsupported ? 'Branches · update Koko here to switch' : 'Branches · finish work and commit first'}</MenuLabel>
    <TextField label="Find or create a branch" size="sm" value={name} onChange={setName} placeholder="Find or create a branch" testId="environment-branch-search" disabled={!writable} />
    <div testId="environment-branch-announcer" role="status" aria-live="polite" aria-label={spoken} style={{ position: 'absolute', left: 0, top: 0, width: 1, height: 1, opacity: 0, pointerEvents: 'none' }} />
    {canCreate && <MenuItem id="create" icon={N.forkThread} label={`Create ${query}`} disabled={!writable} onSelect={() => onSwitch(query, true)} />}
    {matches.map(b => <MenuItem key={b.name} id={`switch:${b.name}`} icon={N.branch} label={b.name} disabled={!writable || b.name.startsWith('-')}
      onSelect={() => onSwitch(b.name, false)} />)}
  </>
}

export function Repositories({ thread, machineId, scope, web, runGit, writable, showEmpty }: Props & { scope: string; web: string | null; showEmpty: boolean }) {
  const t = useTheme()
  const key = `koko.env.repositories.${scope}`
  const [paths, setPaths] = useState(() => load<string[]>(key, []).filter(path => !/^(?:[A-Za-z]:|[/\\])/.test(path) && !path.split(/[/\\]/).includes('..')))
  const [open, setOpen] = useState(false)
  const [scan, setScan] = useState<ProjectsScanReposResult>()
  const [busy, setBusy] = useState(false)
  const [failed, setFailed] = useState(false)
  if (!paths.length && !showEmpty && !open) return <EmptyDetail id="repository" />
  const discover = async () => {
    setBusy(true)
    setFailed(false)
    try { setScan(await callThread(thread.id, 'projects.scan_repos', { path: thread.cwd, depth: 4 }, machineId)) }
    catch (e) { setFailed(true); toastProblem(e, { action: 'find repositories' }) }
    finally { setBusy(false) }
  }
  const show = (value: boolean) => { setOpen(value); if (value && !busy) void discover() }
  const toggle = (path: string) => {
    const next = paths.includes(path) ? paths.filter(p => p !== path) : [...paths, path]
    save(key, next)
    setPaths(next)
  }
  const candidates = scan?.candidates.filter(repo => repo.path !== '.')
  const emptyText = 'No other repositories'
  const limitText = 'Scan limit reached'
  const spoken = repositoriesSpoken({ open, busy, failed, found: candidates?.length ?? null, truncated: !!scan?.truncated, emptyText, limitText })
  const label = 'Choose repositories'
  return <>
    <div style={{ display: 'flex', alignItems: 'center' }}>
      <div style={{ display: 'flex', flexDirection: 'column', flexGrow: 1, minWidth: 0 }}>
        <DetailRow icon={N.repo} label={web ? remoteSlug(web) ?? web : 'Repositories'} tooltip={web ?? 'Find repositories in this workspace'}
          trailing={web && <Icon source={N.external} size={12} color={t.textSecondary} />} onClick={web ? () => openWeb(web) : () => show(true)} />
      </div>
      <Menu testId="environment-repositories" align="end" width={252} panel={{ maxHeight: 330, overflow: 'scroll' }} open={open} onOpenChange={show}
        trigger={() => <Tip label={label} size={24} side="left"><IconButton label={label} icon={N.plus} size="sm" /></Tip>}>
        <div testId="environment-repositories-announcer" role="status" aria-live="polite" aria-label={spoken} style={{ position: 'absolute', left: 0, top: 0, width: 1, height: 1, opacity: 0, pointerEvents: 'none' }} />
        <MenuLabel>{busy ? 'Finding repositories…' : 'Show in this thread'}</MenuLabel>
        {candidates?.map(repo => <MenuItem key={repo.path} id={repo.path} label={repo.path} detail={repo.branch ?? undefined} checked={paths.includes(repo.path)} keepOpen onSelect={() => toggle(repo.path)} />)}
        {candidates?.length === 0 && !busy && <MenuLabel>{emptyText}</MenuLabel>}
        {scan?.truncated && <MenuLabel>{limitText}</MenuLabel>}
        {!busy && <MenuItem id="refresh" icon={A.scanAgain} label="Scan again" keepOpen onSelect={() => void discover()} />}
      </Menu>
    </div>
    {paths.map(path => <Menu key={path} width={235} trigger={() => <DetailRow decorative icon={N.folder} label={path} trailing={<Icon source={N.chevronDown} size={12} color={t.textSecondary} />} />}>
      <MenuLabel>{candidates?.find(repo => repo.path === path)?.branch ?? path}</MenuLabel>
      <MenuItem id="status" label="Show changes in terminal" onSelect={() => runGit(['-C', path, 'status', '--short', '--branch'])} />
      <MenuItem id="commit" label="Choose files and commit…" disabled={!writable} onSelect={() => runGit(['-C', path, 'commit', '--interactive'])} />
      <MenuItem id="push" label="Push branch" disabled={!writable} onSelect={() => runGit(['-C', path, 'push'])} />
      <MenuItem id="remove" label="Remove from this thread" icon={A.removeFromThread} onSelect={() => toggle(path)} />
    </Menu>)}
  </>
}
