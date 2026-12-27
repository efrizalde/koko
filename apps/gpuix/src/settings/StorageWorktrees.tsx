// Settings → Storage → Worktrees (#1071): every Koko-managed worktree by project, with a status, the conversations
// that used it and an estimated size, and a free-up that removes only the safe ones in the current view. The daemon
// decides what is safe and checks each again just before removal; this page never forces anything.
import { useEffect, useMemo, useRef, useState } from 'react'
import type { StorageWorktree } from '../../../../packages/koko-client/src/types.ts'
import { HEALTH_LABEL, freeUpBody, freeUpLabel, freeUpOutcome, groupWorktrees, safeWorktrees, supportsStorageWorktrees, totalLine, worktreeDetail } from '../../../../packages/koko-client/src/storageWorktrees.ts'
import { AlertDialog, AlertDialogClose, AlertDialogDescription, AlertDialogFooter, AlertDialogHeader, AlertDialogTitle } from '../kit/AlertDialog.tsx'
import { Button } from '../kit/Button.tsx'
import { Segmented } from '../kit/Segmented.tsx'
import { toastProblem } from '../problems/toast.ts'
import { getClient } from '../state.ts'
import { Label, useTheme } from '../ui.tsx'
import { Row, Section, Select } from './controls.tsx'
import { useResource } from './resource.ts'
import { InlineSkeleton } from './skeletons.tsx'
import { formatBytes } from './Storage.tsx'

const ALL = 'all'
type Show = 'all' | 'safe' | 'kept'
const TABULAR = { fontVariantNumeric: 'tabular-nums' } as never

export function StorageWorktrees() {
  const supported = supportsStorageWorktrees(getClient()?.info?.features)
  if (!supported) return null
  return <WorktreesSection />
}

function WorktreesSection() {
  const t = useTheme()
  const { data, error, loading, refresh } = useResource('storage.worktrees', {})
  const [sizes, setSizes] = useState<Record<string, { total: number; build: number }>>({})
  const [project, setProject] = useState(ALL)
  const [show, setShow] = useState<Show>('all')
  const [confirming, setConfirming] = useState(false)
  const [freeing, setFreeing] = useState(false)
  const [outcome, setOutcome] = useState<string | null>(null)

  // Fill in sizes for rows the daemon hasn't measured yet, one at a time, and stop when the page closes.
  const measuring = useRef(false)
  useEffect(() => {
    const client = getClient()
    const missing = (data?.worktrees ?? []).filter((row) => row.estimated_bytes == null && row.health !== 'missing' && !sizes[row.path])
    if (!client || measuring.current || missing.length === 0) return
    let live = true
    measuring.current = true
    void (async () => {
      for (const row of missing) {
        if (!live) break
        try {
          const usage = await client.call('cleanup.worktree.usage', { path: row.path })
          if (live) setSizes((current) => ({ ...current, [row.path]: { total: usage.total_bytes, build: usage.build_output_bytes } }))
        } catch {
          // A folder that vanished or can't be read keeps "measuring" off its row; the list itself still loads.
          if (live) setSizes((current) => ({ ...current, [row.path]: { total: 0, build: 0 } }))
        }
      }
      measuring.current = false
    })()
    return () => { live = false; measuring.current = false }
  }, [data])

  const rows: StorageWorktree[] = useMemo(() => (data?.worktrees ?? []).map((row) => {
    const size = sizes[row.path]
    return size && row.estimated_bytes == null ? { ...row, estimated_bytes: size.total, build_output_bytes: size.build } : row
  }), [data, sizes])
  const projects = groupWorktrees(rows)
  const inProject = project === ALL ? rows : rows.filter((row) => row.project_id === project)
  const visible = inProject.filter((row) => show === 'all' || (show === 'safe') === (row.health === 'safe'))
  const safe = safeWorktrees(inProject)
  const scopeName = project === ALL ? 'all projects' : projects.find((group) => group.projectId === project)?.projectName ?? 'this project'

  const free = async () => {
    const client = getClient()
    if (!client || freeing) return
    setFreeing(true)
    try {
      const result = await client.call('storage.worktrees.free', { paths: safe.map((row) => row.path), ...(project === ALL ? {} : { project_id: project }) })
      setOutcome(freeUpOutcome(result, formatBytes))
      setConfirming(false)
      refresh()
    } catch (problem) {
      toastProblem(problem, { action: 'free up worktrees' })
    } finally {
      setFreeing(false)
    }
  }

  const secondary = (text: string, color = t.textSecondary) => <Label color={color} size={14} lineHeight={21.7} style={{ maxWidth: 451, width: '100%' }}>{text}</Label>
  const filters = rows.length > 0 && <div style={{ display: 'flex', alignItems: 'center', gap: 8 }}>
    {projects.length > 1 && <Select testId="storage-worktrees-project" label="Project" value={project} options={[{ value: ALL, label: 'All projects' }, ...projects.map((group) => ({ value: group.projectId, label: group.projectName }))]} onChange={(value: string) => { setProject(value); setOutcome(null) }} />}
    <Segmented testId="storage-worktrees-show" aria-label="Show" size="sm" value={show} onChange={(value) => setShow(value as Show)} options={[
      { value: 'all', label: 'All', count: inProject.length },
      { value: 'safe', label: 'Can be freed', count: safe.length },
      { value: 'kept', label: 'Kept', count: inProject.length - safe.length },
    ]} />
  </div>

  const groups = groupWorktrees(visible)
  return <>
    <div testId="storage-worktrees-announcer" role="status" aria-live="polite" aria-label={outcome ?? (loading ? 'Reading worktrees' : totalLine(inProject, formatBytes))} style={{ position: 'absolute', left: 0, top: 0, width: 1, height: 1, opacity: 0, pointerEvents: 'none' }} />
    <Section id="storage-worktrees" title="Worktrees" accessory={filters}>
      <Row testId="storage-worktrees-total" title={project === ALL ? 'All worktrees' : scopeName} wrap description={<div style={{ display: 'flex', flexDirection: 'column', gap: 2 }}>
        {error ? secondary('Koko could not read the worktrees. Reopen this page to try again.') : loading && !data ? <InlineSkeleton width={280} height={13} label="Loading worktrees" /> : secondary(`${totalLine(inProject, formatBytes)}. Sizes are estimates.`)}
        {outcome && secondary(outcome, t.text)}
      </div>}>
        {safe.length > 0 && <Button testId="storage-worktrees-free" onClick={() => { setOutcome(null); setConfirming(true) }}>{freeUpLabel(safe.length)}</Button>}
      </Row>
      {groups.flatMap((group) => [
        ...(project === ALL ? [<Row key={`p-${group.projectId}`} testId={`storage-worktrees-project-${group.projectId}`} title={group.projectName} description={group.unmeasured ? 'Measuring…' : undefined}>
          <Label color={t.textSecondary} size={14} lineHeight={21} style={TABULAR}>{group.bytes > 0 ? `about ${formatBytes(group.bytes)}` : ''}</Label>
        </Row>] : []),
        ...group.worktrees.map((row) => <Row key={row.path} testId="storage-worktree" title={row.branch} wrap
          description={<div style={{ display: 'flex', flexDirection: 'column', gap: 2 }}>
            {secondary(worktreeDetail(row))}
            <Label color={t.textTertiary} size={12} lineHeight={18} truncate style={{ maxWidth: 451 }}>{row.path}</Label>
          </div>}>
          <div aria-label={`${row.branch}: ${HEALTH_LABEL[row.health]}`} style={{ display: 'flex', flexDirection: 'column', alignItems: 'flex-end', gap: 2 }}>
            <Label color={row.health === 'safe' ? t.green : t.textSecondary} size={13} lineHeight={18} weight={500}>{HEALTH_LABEL[row.health]}</Label>
            <Label color={t.textSecondary} size={13} lineHeight={18} style={TABULAR}>{row.estimated_bytes == null ? 'Measuring…' : row.estimated_bytes > 0 ? formatBytes(row.estimated_bytes) : ''}</Label>
          </div>
        </Row>),
      ])}
    </Section>
    <AlertDialog open={confirming} onOpenChange={(open) => { if (!open && !freeing) setConfirming(false) }} width={448} testId="storage-worktrees-confirm">
      <AlertDialogHeader>
        <AlertDialogTitle>{`${freeUpLabel(safe.length)}?`}</AlertDialogTitle>
        <AlertDialogDescription>{freeUpBody(safe, scopeName, formatBytes)}</AlertDialogDescription>
      </AlertDialogHeader>
      <AlertDialogFooter>
        <AlertDialogClose variant="outline" testId="storage-worktrees-cancel">Cancel</AlertDialogClose>
        <Button variant="destructive" testId="storage-worktrees-confirm-free" busy={freeing} onClick={() => void free()}>Free up</Button>
      </AlertDialogFooter>
    </AlertDialog>
  </>
}
