import { Working } from '../kit/Working.tsx'
import { useEffect, useRef, useState } from 'react'
import type { WorktreeInspectResult } from '../../../../packages/koko-client/src/types.ts'
import { Dialog, DialogHeader } from '../nav/overlay.tsx'
import { N } from '../nav/glyphs.ts'
import { Button } from '../kit/Button.tsx'
import { Checkbox } from '../kit/Checkbox.tsx'
import { refreshLists, requireThreadClient, threadClient, useApp } from '../state.ts'
import { asError, errorMessage } from '../../../../packages/koko-client/src/problem.ts'
import { ProblemRow } from '../kit/Problem.tsx'
import { ProblemLine } from '../problems/Line.tsx'
import { worktreeLock, worktreeLockCopy } from './worktreeProblem.ts'
import { comparisonWorktreeSiblings, removeComparisonWorktrees } from './comparisonCleanup.ts'
import { FONT_MONO } from '../theme.ts'
import { Label, useTheme } from '../ui.tsx'
import { worktreeCleanupSpoken } from './worktreeCleanupSpoken.ts'

export function WorktreeCleanup({ threadId, machineId, close }: { threadId: string; machineId?: string; close: () => void }) {
  const t = useTheme()
  const threads = useApp((s) => s.threads)
  const thread = threads.find((th) => th.id === threadId && th.machineId === machineId)
  const siblings = comparisonWorktreeSiblings(threads, threadId, machineId)
  const [inspection, setInspection] = useState<WorktreeInspectResult | null>(null)
  const [error, setError] = useState<Error | null>(null)
  const failed = useRef<'inspect' | 'remove'>('inspect')
  const [busy, setBusy] = useState(false)
  const [force, setForce] = useState(false)
  const [deleteBranch, setDeleteBranch] = useState(false)
  const [alsoSiblings, setAlsoSiblings] = useState(false)
  const [siblingResult, setSiblingResult] = useState<{ removed: number; kept: number } | null>(null)
  const [reload, setReload] = useState(0)
  useEffect(() => {
    let live = true
    failed.current = 'inspect'; setError(null); setInspection(null); setForce(false); setDeleteBranch(false); setAlsoSiblings(false); setSiblingResult(null)
    // The worktree is on the machine that owns the thread; a machine that is away fails with its own "is offline" problem.
    let client
    try { client = requireThreadClient(threadId, machineId) } catch (e) { setError(asError(e)); return }
    void client.call('threads.worktree.inspect', { thread_id: threadId }).then((next) => { if (live) setInspection(next) }, (e) => { if (live) setError(asError(e)) })
    return () => { live = false }
  }, [threadId, machineId, reload])
  const remove = async () => {
    setBusy(true); setError(null); failed.current = 'remove'
    try {
      const client = requireThreadClient(threadId, machineId)
      const next = await client.call('threads.worktree.remove', { thread_id: threadId, force, delete_branch: deleteBranch })
      // Siblings go last and never forced: a folder with changes, unmerged
      // commits, or a blocker is kept for its own run to sort out.
      if (alsoSiblings && siblings.length > 0) setSiblingResult(await removeComparisonWorktrees(siblings.map((sibling) => sibling.id), (id) => client.call('threads.worktree.remove', { thread_id: id, force: false, delete_branch: false })))
      setInspection(next); setForce(false); if (threadClient(threadId, machineId) === client) void refreshLists()
    }
    catch (e) { setError(asError(e)) } finally { setBusy(false) }
  }
  const unsafe = inspection && (!inspection.clean || !inspection.merged)
  const dismiss = () => { if (!busy) close() }
  // A title that already ends a sentence ("…ok.", a truncated "…") takes no second full stop.
  const title = thread?.title ?? 'This thread'
  const lead = /[.!?…]$/.test(title) ? title : `${title}.`
  return <Dialog onClose={dismiss} width={512} testId="worktree-cleanup"><DialogHeader title={inspection?.exists === false ? 'Worktree removed' : 'Remove this worktree?'} description={`${lead} Keep this conversation and saved source. Continuing recreates its worktree.`} onClose={dismiss} />
    <div style={{ display: 'flex', flexDirection: 'column', gap: 12, paddingLeft:16, paddingRight:16, paddingTop:12, paddingBottom:12 }}>
      <div role="status" aria-live="polite" aria-label={worktreeCleanupSpoken({ busy, failed: !!error, inspection })} style={{ position: 'absolute', left: 0, top: 0, width: 1, height: 1, opacity: 0, pointerEvents: 'none' }} />
      {error && <WorktreeProblem error={error} retry={failed.current === 'remove' ? () => void remove() : () => setReload((n) => n + 1)} action={failed.current === 'remove' ? 'remove the worktree' : 'check the worktree'} />}
      {!inspection && !error && <Working size={14} label="Checking worktree owners and source" />}
      {inspection && <><Label color={t.text} size={14} lineHeight={22} font={FONT_MONO}>{inspection.path}</Label><Label color={t.text} size={14}>{`Branch: ${inspection.branch}`}</Label>
        {inspection.exists ? <>
          <Label color={t.text} size={14} lineHeight={22}>{`${inspection.clean ? 'Source is clean.' : 'Source has changes.'} ${inspection.merged ? 'The branch is merged into the project checkout.' : 'The branch has commits that are not merged into the project checkout.'}`}</Label>
          {inspection.merged_explanation && <Label color={t.textSecondary} size={14} lineHeight={22}>{inspection.merged_explanation}</Label>}
          {inspection.blockers.map((blocker) => <Label key={blocker} color={t.red} size={14}>{blocker}</Label>)}
          {unsafe && <CheckRow testId="worktree-force" label="Remove the folder anyway" checked={force} onChange={setForce} disabled={busy}>Remove the folder anyway. Save tracked and untracked source in a Git recovery ref first; restore it when this conversation continues. Keep unmerged commits on their branch.</CheckRow>}
          {siblings.length > 0 && <CheckRow testId="worktree-compare-siblings" label="Also remove clean comparison worktrees" checked={alsoSiblings} onChange={setAlsoSiblings} disabled={busy}>{`Also remove the other ${siblings.length} comparison ${siblings.length === 1 ? 'worktree' : 'worktrees'} when clean and merged. A run with changes or unmerged commits keeps its folder.`}</CheckRow>}
          <CheckRow testId="worktree-delete-branch" label="Delete the merged branch" checked={deleteBranch} onChange={setDeleteBranch} disabled={busy || !inspection.merged}>Delete the merged branch. Keep the recovery ref so continuation can recreate it.</CheckRow>
          {inspection.ignored_files > 0 && <Label color={t.textSecondary} size={14}>{`${inspection.ignored_files} ignored files remain. Move deliverables or remove build output before continuing.`}</Label>}
        </> : <><Label color={t.text} size={14}>The folder is removed. Your conversation and source recovery ref remain available.</Label>
          {siblingResult && <Label color={t.textSecondary} size={14} lineHeight={22}>{`Comparison worktrees removed: ${siblingResult.removed}. Kept: ${siblingResult.kept}. Open a kept run to check its source before removing its folder.`}</Label>}</>}
      </>}
      <div style={{ display: 'flex', alignItems: 'center', justifyContent: 'flex-end', gap: 8 }}>{inspection?.exists === false ? <Button size="lg" variant="primary" disabled={busy} onClick={dismiss}>Done</Button> : <><Button size="lg" variant="ghost" icon={N.refresh} disabled={busy} onClick={() => setReload((n) => n + 1)}>Refresh</Button><div style={{ flexGrow: 1 }} /><Button size="lg" variant="secondary" disabled={busy} onClick={dismiss}>Keep worktree</Button><Button size="lg" variant="destructive" testId="worktree-remove" disabled={busy || !inspection || inspection.blockers.length > 0 || (!!unsafe && !force)} onClick={() => void remove()}>{busy ? 'Removing…' : force ? 'Remove worktree anyway' : 'Remove worktree'}</Button></>}</div>
    </div>
  </Dialog>
}

/** A failed check or removal: a file lock names the program and says the work is safe; anything else is worded by `describeProblem`. */
export function WorktreeProblem({ error, retry, action }: { error: Error; retry?: () => void; action: string }) {
  const lock = worktreeLock(errorMessage(error))
  if (!lock) return <ProblemLine error={error} action={action} retry={retry} testId="worktree-problem" />
  const copy = worktreeLockCopy(lock)
  return <ProblemRow tone="warning" icon="lock" title={copy.title} body={copy.body} primary={retry ? { label: 'Try again', onClick: retry, testId: 'worktree-problem-retry' } : undefined} detail={errorMessage(error)} testId="worktree-problem" />
}

/** A kit checkbox and its sentence: the sentence is part of the hit area. */
function CheckRow({ checked, onChange, label, disabled, testId, children }: { checked: boolean; onChange: (v: boolean) => void; label: string; disabled?: boolean; testId?: string; children: string }) {
  const t = useTheme()
  return <div style={{ display: 'flex', alignItems: 'flex-start', gap: 10 }}>
    <Checkbox testId={testId} aria-label={label} checked={checked} onCheckedChange={onChange} disabled={disabled} style={{ marginTop: 3 }} />
    <div onClick={() => { if (!disabled) onChange(!checked) }} style={{ display: 'flex', flexBasis: 0, flexGrow: 1, minWidth: 0, cursor: disabled ? 'default' : 'pointer' }}><Label color={disabled ? t.textTertiary : t.text} size={14} lineHeight={22} style={{ flexBasis: 0, flexGrow: 1, minWidth: 0 }}>{children}</Label></div>
  </div>
}
