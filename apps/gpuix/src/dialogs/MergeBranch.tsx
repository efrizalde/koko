import { Working } from '../kit/Working.tsx'
import { useEffect, useRef, useState } from 'react'
import type { WorktreeMergePreviewResult, WorktreeMergeResult } from '../../../../packages/koko-client/src/types.ts'
import { Dialog, DialogHeader } from '../nav/overlay.tsx'
import { N } from '../nav/glyphs.ts'
import { Button } from '../kit/Button.tsx'
import { Select } from '../kit/Select.tsx'
import { refreshLists, requireThreadClient, threadClient, useApp } from '../state.ts'
import { asError } from '../../../../packages/koko-client/src/problem.ts'
import { ProblemLine } from '../problems/Line.tsx'
import { FONT_MONO } from '../theme.ts'
import { Label, useTheme } from '../ui.tsx'
import { mergeBranchSpoken } from './mergeBranchSpoken.ts'

export function MergeBranch({ threadId, machineId, close }: { threadId: string; machineId?: string; close: () => void }) {
  const t = useTheme()
  const thread = useApp((s) => s.threads.find((th) => th.id === threadId && th.machineId === machineId))
  const [preview, setPreview] = useState<WorktreeMergePreviewResult | null>(null)
  const [result, setResult] = useState<WorktreeMergeResult | null>(null)
  const [error, setError] = useState<Error | null>(null)
  const [checking, setChecking] = useState(true)
  const [busy, setBusy] = useState(false)
  const [merging, setMerging] = useState<{ source: string; target: string } | null>(null)
  const [target, setTarget] = useState<string | null>(null)
  const [reload, setReload] = useState(0)
  const request = useRef(0)
  useEffect(() => {
    const mine = ++request.current
    setChecking(true)
    let client
    try { client = requireThreadClient(threadId, machineId) } catch (e) { setError(asError(e)); setChecking(false); return }
    void client.call('threads.worktree.merge_preview', { thread_id: threadId, ...(target ? { target_branch: target } : {}) })
      .then((next) => {
        if (request.current !== mine) return
        setPreview(next); setChecking(false)
      }, (e) => {
        if (request.current !== mine) return
        setError(asError(e)); setChecking(false)
      })
  }, [threadId, machineId, target, reload])
  const merge = async () => {
    if (!preview?.target_branch || !preview.target_head) return
    setBusy(true); setError(null); setMerging({ source: preview.source_branch, target: preview.target_branch })
    try {
      const client = requireThreadClient(threadId, machineId)
      const next = await client.call('threads.worktree.merge', {
        thread_id: threadId,
        target_branch: preview.target_branch,
        expected_source_head: preview.source_head,
        expected_target_head: preview.target_head,
      })
      setResult(next)
      if (threadClient(threadId, machineId) === client) void refreshLists()
    } catch (e) {
      // The branch may have moved under the preview. Clear the stale
      // commits and verdict before rechecking, keep the refusal alert
      // beside Checking, then speak only the fresh preview.
      setPreview(null); setChecking(true); setError(asError(e))
      setReload((n) => n + 1)
    } finally { setBusy(false); setMerging(null) }
  }
  const dismiss = () => { if (!busy) close() }
  const source = preview?.source_branch ?? thread?.worktree?.branch ?? 'This branch'
  const canMerge = preview?.verdict === 'fast_forward' && !busy
  const truncated = preview && preview.commit_count > preview.commits.length
  return <Dialog onClose={dismiss} width={512} testId="worktree-merge"><DialogHeader title="Merge branch" description={`${source} into a local branch. Fast-forward only.`} onClose={dismiss} />
    <div style={{ display: 'flex', flexDirection: 'column', gap: 12, paddingLeft: 16, paddingRight: 16, paddingTop: 12, paddingBottom: 12 }}>
      <div role="status" aria-live="polite" aria-label={mergeBranchSpoken({ merging, preview, result })} style={{ position: 'absolute', left: 0, top: 0, width: 1, height: 1, opacity: 0, pointerEvents: 'none' }} />
      {error && <ProblemLine error={error} action="merge the branch" testId="worktree-merge-problem" />}
      {checking && !result && <Working size={14} label="Checking branches" />}
      {preview && !result && <>
        <div style={{ display: 'flex', alignItems: 'center', gap: 10 }}>
          <Label color={t.textSecondary} size={14}>Into</Label>
          <div style={{ flexGrow: 1, minWidth: 0 }}>
            <Select testId="worktree-merge-target" label="Target branch" value={preview.target_branch} disabled={busy || preview.targets.length === 0}
              options={preview.targets.map((branch) => ({ value: branch, label: branch }))}
              onValueChange={(branch) => { setPreview(null); setError(null); setChecking(true); setTarget(branch) }} />
          </div>
        </div>
        {preview.commits.length > 0 && <div testId="worktree-merge-commits" style={{ display: 'flex', flexDirection: 'column', gap: 4, maxHeight: 180, overflowY: 'scroll' }}>
          {preview.commits.map((commit) => <div key={commit.id} style={{ display: 'flex', gap: 10, minWidth: 0 }}>
            <Label color={t.textSecondary} size={13} font={FONT_MONO}>{commit.id.slice(0, 7)}</Label>
            <Label color={t.text} size={14} style={{ flexBasis: 0, flexGrow: 1, minWidth: 0 }}>{commit.subject}</Label>
          </div>)}
          {truncated && <Label color={t.textSecondary} size={13}>{`And ${preview.commit_count - preview.commits.length} more.`}</Label>}
        </div>}
        <Label color={preview.verdict === 'fast_forward' || preview.verdict === 'already_merged' ? t.text : t.red} size={14} lineHeight={22}>{preview.message}</Label>
      </>}
      {result && <Label color={t.text} size={14} lineHeight={22}>{result.already_merged ? `Already merged into ${result.target_branch}.` : `Merged into ${result.target_branch} at ${result.head.slice(0, 7)}.`}</Label>}
      <div style={{ display: 'flex', alignItems: 'center', justifyContent: 'flex-end', gap: 8 }}>
        {result ? <Button size="lg" variant="primary" disabled={busy} onClick={dismiss}>Done</Button> : <>
          <Button size="lg" variant="ghost" icon={N.refresh} disabled={busy} onClick={() => { setPreview(null); setError(null); setChecking(true); setReload((n) => n + 1) }}>Refresh</Button>
          <div style={{ flexGrow: 1 }} />
          <Button size="lg" variant="secondary" disabled={busy} onClick={dismiss}>Cancel</Button>
          <Button size="lg" variant="primary" testId="worktree-merge-confirm" disabled={!canMerge} onClick={() => void merge()}>{busy ? 'Merging…' : 'Merge'}</Button>
        </>}
      </div>
    </div>
  </Dialog>
}
