// Settings → Projects (#297): what happens when a project's threads settle, and its worktrees' disk use with
// "Clean build output". Sizes load row by row after the list, so a large worktree never holds up the page.
import { useEffect, useState } from 'react'
import { DEFAULT_BUILD_OUTPUT_FOLDERS, type CleanupWorktree, type CleanupWorktreeCleanResult, type CleanupWorktreeUsage, type OlderAfter, type SettleAfter, type ThreadCleanupSettings } from '../../../../packages/koko-client/src/types.ts'
import { OLDER_AFTER_CHOICES } from '../../../../packages/koko-client/src/older.ts'
import { Button } from '../kit/Button.tsx'
import { TextField } from '../kit/Field.tsx'
import { Switch } from '../kit/Switch.tsx'
import { toastProblem } from '../problems/toast.ts'
import { getClient, useApp } from '../state.ts'
import { Label, useTheme } from '../ui.tsx'
import { Row, Section, Select } from './controls.tsx'
import { formatBytes } from './Storage.tsx'
import { useResource } from './resource.ts'
import { SkeletonRows } from './skeletons.tsx'
import { projectWorktreesSpoken, WORKTREES_EMPTY_BODY, WORKTREES_EMPTY_TITLE, WORKTREES_FAILED_BODY, WORKTREES_FAILED_TITLE } from './projectWorktreesSpoken.ts'
import { worktreeCleanSpoken } from './worktreeCleanSpoken.ts'
import { latestSettings, updateSettings, useSettings } from './store.ts'

const TABULAR = { fontVariantNumeric: 'tabular-nums' } as never

const SETTLE_CHOICES: { value: SettleAfter; label: string }[] = [
  { value: 'never', label: 'Only when archived' },
  { value: 'thirty_minutes', label: 'After 30 minutes idle' },
  { value: 'two_hours', label: 'After 2 hours idle' },
  { value: 'one_day', label: 'After a day idle' },
]

/** The folder list as people type it: names separated by commas or spaces. */
export function parseFolders(text: string): string[] {
  const names = text.split(/[\s,]+/).map((name) => name.trim()).filter((name) => name && name !== '.' && name !== '..' && name !== '.git' && !/[\\/]/.test(name))
  return [...new Set(names)]
}

function folderText(cleanup: ThreadCleanupSettings): string {
  return (cleanup.build_output_folders?.length ? cleanup.build_output_folders : DEFAULT_BUILD_OUTPUT_FOLDERS).join(', ')
}

export function Projects() {
  const projects = useApp((s) => s.projects)
  const { settings } = useSettings()
  const [projectId, setProjectId] = useState(projects[0]?.id ?? '')
  const project = projects.find((p) => p.id === projectId) ?? projects[0]
  if (!settings) return null
  if (!project) return <Section title="Projects"><Row title="No projects yet" description="Add a project from the sidebar, then choose what happens when its threads settle." /></Section>
  const cleanup = settings.thread_cleanup?.[project.id] ?? {}
  const change = (patch: Partial<ThreadCleanupSettings>) => {
    const current = latestSettings()?.thread_cleanup ?? {}
    void updateSettings({ thread_cleanup: { ...current, [project.id]: { ...current[project.id], ...patch } } })
  }
  const changeOlderAfter = (value: string) => {
    const current = latestSettings()?.thread_cleanup ?? {}
    const next = { ...current[project.id] }
    if (value === 'inherit') delete next.older_after
    else next.older_after = value as OlderAfter
    void updateSettings({ thread_cleanup: { ...current, [project.id]: next } })
  }
  return <>
    <Section id="project-settle" title="When a thread settles">
      {projects.length > 1 && <Row title="Project"><Select label="Project" testId="projects-select" value={project.id} onChange={setProjectId} options={projects.map((p) => ({ value: p.id, label: p.name }))} /></Row>}
      {settings.older_after !== undefined && <Row searchId="project-auto-settle" title="Auto-settle inactive threads" description="Threads in this project with no new turn settle into the Settled group. Pinned, working, waiting and unread threads stay active.">
        <Select label="Auto-settle inactive threads" testId="projects-older-after" value={cleanup.older_after ?? 'inherit'} onChange={changeOlderAfter} options={[{ value: 'inherit', label: 'Use the general setting' }, ...OLDER_AFTER_CHOICES]} />
      </Row>}
      <Row title="Settle threads" description="A thread settles when you archive it, or after it sits idle this long. Finishing a turn never settles it.">
        <Select label="Settle threads" testId="projects-settle-after" value={cleanup.settle_after ?? 'never'} onChange={(value) => change({ settle_after: value as SettleAfter })} options={SETTLE_CHOICES} />
      </Row>
      <Row title="Stop what a thread started when it settles" description="Dev servers and other processes its agent or terminals left running.">
        <Switch aria-label="Stop what a thread started when it settles" testId="projects-stop-on-settle" checked={!!cleanup.stop_on_settle} onCheckedChange={(stop_on_settle) => change({ stop_on_settle })} />
      </Row>
      <Row searchId="clean-on-settle" title="Clean build output when it settles" description="Removes the build folders below from the thread’s worktree. Source, tracked files and files in use stay.">
        <Switch aria-label="Clean build output when it settles" testId="projects-clean-on-settle" checked={!!cleanup.clean_on_settle} onCheckedChange={(clean_on_settle) => change({ clean_on_settle })} />
      </Row>
      <Row title="Clean build output when archiving" description="Removes the build folders below from the thread’s worktree. Source, tracked files and files in use stay.">
        <Switch aria-label="Clean build output when archiving" testId="projects-clean-on-archive" checked={!!cleanup.clean_on_archive} onCheckedChange={(clean_on_archive) => change({ clean_on_archive })} />
      </Row>
      <FolderRow key={project.id} cleanup={cleanup} onSave={(names) => change({ build_output_folders: names.join(',') === DEFAULT_BUILD_OUTPUT_FOLDERS.join(',') ? [] : names })} />
    </Section>
    <Worktrees key={project.id} projectId={project.id} />
  </>
}

function FolderRow({ cleanup, onSave }: { cleanup: ThreadCleanupSettings; onSave: (names: string[]) => void }) {
  const [draft, setDraft] = useState(folderText(cleanup))
  const save = () => {
    const names = parseFolders(draft)
    if (names.length === 0) { setDraft(folderText(cleanup)); return }
    setDraft(names.join(', '))
    if (names.join(', ') !== folderText(cleanup)) onSave(names)
  }
  const t = useTheme()
  // The list is long, so the field takes the row's full width under its description.
  return <Row title="Build output folders" description={<div style={{ display: 'flex', flexDirection: 'column', gap: 10, width: '100%', minWidth: 0 }}>
    <Label color={t.textSecondary} size={14} lineHeight={21.7}>Only folders git ignores are removed.</Label>
    <TextField label="Build output folders" testId="projects-folders" width="100%" value={draft} onChange={setDraft} onBlur={save} onSubmit={save} />
  </div>} />
}

function Worktrees({ projectId }: { projectId: string }) {
  const list = useResource('cleanup.worktrees', { project_id: projectId })
  const worktrees = list.data?.worktrees ?? []
  const spoken = projectWorktreesSpoken({ loaded: !!list.data, loading: list.loading, failed: !!list.error, count: worktrees.length })
  return <>
    <div testId="project-worktrees-announcer" role="status" aria-live="polite" aria-label={spoken} style={{ position: 'absolute', left: 0, top: 0, width: 1, height: 1, opacity: 0, pointerEvents: 'none' }} />
    <Section id="project-worktrees" title="Worktrees">
      {list.error
        ? <Row title={WORKTREES_FAILED_TITLE} description={WORKTREES_FAILED_BODY} />
        : !list.data
          ? <SkeletonRows testId="project-worktrees-loading" label="Reading worktrees" rows={[{ titleWidth: 176, descWidth: 248, control: 'button' }, { titleWidth: 148, descWidth: 212, control: 'button' }]} />
          : worktrees.length === 0
            ? <Row title={WORKTREES_EMPTY_TITLE} description={WORKTREES_EMPTY_BODY} />
            : worktrees.map((worktree) => <WorktreeRow key={worktree.path} worktree={worktree} />)}
    </Section>
  </>
}

/** The last path component, for a worktree with no thread. */
const folderName = (path: string) => path.split(/[\\/]/).filter(Boolean).pop() ?? path

function WorktreeRow({ worktree }: { worktree: CleanupWorktree }) {
  const t = useTheme()
  const [usage, setUsage] = useState<CleanupWorktreeUsage | null>(null)
  const [failed, setFailed] = useState(false)
  const [busy, setBusy] = useState(false)
  const [result, setResult] = useState<CleanupWorktreeCleanResult | null>(null)
  useEffect(() => {
    let live = true
    void getClient()?.call('cleanup.worktree.usage', { path: worktree.path }).then((next) => { if (live) setUsage(next) }, () => { if (live) setFailed(true) })
    return () => { live = false }
  }, [worktree.path])
  const clean = async () => {
    const client = getClient()
    if (!client) return
    setBusy(true)
    try {
      const next = await client.call('cleanup.worktree.clean', { path: worktree.path })
      setResult(next); setUsage(next.usage)
    } catch (e) {
      toastProblem(e, { action: 'clean the build output' })
    } finally { setBusy(false) }
  }
  const title = worktree.thread_title ?? folderName(worktree.path)
  const settled = worktree.settled === 'archived' ? 'Archived' : worktree.settled === 'idle' ? 'Settled' : null
  const branch = [worktree.branch ?? 'Detached', settled].filter(Boolean).join(' · ')
  const skipped = result?.skipped ?? []
  const keptLines = skipped.slice(0, 3).map((skip) => `Kept ${skip.path}: ${skipWhy(skip)}.`)
  if (skipped.length > 3) keptLines.push(`Kept ${skipped.length - 3} more folders.`)
  const freedLine = result ? (result.freed_bytes > 0 ? `Freed ${formatBytes(result.freed_bytes)}.` : result.removed.length ? 'Removed, but the disk gained no space: other links still hold the files.' : 'Nothing to remove.') : null
  const spoken = worktreeCleanSpoken({ title, busy, freedLine, keptLines, snapshotNote: !!(result?.snapshots_may_hold && result.freed_bytes > 0) })
  return <><div testId={`worktree-clean-announcer-${folderName(worktree.path)}`} role="status" aria-live="polite" aria-label={spoken} style={{ position: 'absolute', left: 0, top: 0, width: 1, height: 1, opacity: 0, pointerEvents: 'none' }} /><Row title={title} description={<div style={{ display: 'flex', flexDirection: 'column', gap: 2, minWidth: 0, width: '100%' }}>
    <Label color={t.textSecondary} size={13} lineHeight={20} truncate>{branch}</Label>
    {freedLine && <Label color={t.text} size={13} lineHeight={20} style={TABULAR}>{freedLine}</Label>}
    {keptLines.map((line) => <Label key={line} color={t.textTertiary} size={12} lineHeight={18} truncate>{line}</Label>)}
    {result?.snapshots_may_hold && result.freed_bytes > 0 && <Label color={t.textTertiary} size={12} lineHeight={18}>Time Machine snapshots can hold some of it until they expire.</Label>}
  </div>}>
    <div testId={`worktree-usage-${folderName(worktree.path)}`} style={{ display: 'flex', flexDirection: 'column', alignItems: 'flex-end', gap: 2 }}>
      <Label color={t.textSecondary} size={13} lineHeight={20} style={TABULAR}>{usage ? formatBytes(usage.total_bytes) : failed ? 'Size unknown' : 'Measuring…'}</Label>
      {usage && usage.build_output_bytes > 0 && <Label color={t.textTertiary} size={12} lineHeight={18} style={TABULAR}>{`${formatBytes(usage.build_output_bytes)} build output`}</Label>}
    </div>
    <Button size="sm" testId={`worktree-clean-${folderName(worktree.path)}`} busy={busy} disabled={!usage || usage.build_output_bytes === 0} onClick={() => void clean()}>Clean build output</Button>
  </Row></>
}

/** Why a folder stayed, to follow "Kept <folder>: ". */
export function skipWhy(skip: { reason: string; detail?: string }): string {
  switch (skip.reason) {
    case 'in_use': return `in use by ${skip.detail ?? 'a running process'}`
    case 'tracked': return 'git tracks files in it'
    case 'not_ignored': return 'git doesn’t ignore it'
    case 'unchecked': return 'Koko couldn’t check which files are open'
    default: return 'removing it failed'
  }
}
