import { Spinner } from '../kit/Spinner.tsx'
import { Icon, glyph } from '../icons.tsx'
import { N } from '../nav/glyphs.ts'
const REVIEW_ICON = glyph('message-square-quote')
import { useEffect, useMemo, useState } from 'react'
import { clearReviewDraft, reuseReviewDraftText, reviewDraftIsStale } from '@/state/prReviewModel'
import { agoPhrase } from '@/views/pullRequests/prFormat'
import { approveHeader, approvalNote, assessPullRequest, groupChecks, isGitLabMergeRequest, type CheckGroup } from '../../../../packages/koko-client/src/pullRequests.ts'
import type { Project } from '../../../../packages/koko-client/src/types.ts'
import { ownProjectId, useApp } from '../state.ts'
import { Menu, MenuCheckboxItem, MenuItem, MenuSeparator, Dialog, DialogHeader, Tip } from '../nav/overlay.tsx'
import { popoverStyle, PopupLayer } from '../composer/Menu.tsx'
import { getNav } from '../nav/store.ts'
import { ensureLoaded, useComposer } from '../composer/store.ts'
import { Label, REDUCED_MOTION, useTheme } from '../ui.tsx'
import { column, row } from '../usage/controls.tsx'
import { Button } from '../kit/Button.tsx'
import { IconButton } from '../kit/IconButton.tsx'
import { RadioRow } from '../kit/RadioRow.tsx'
import { Tabs, type TabsItem } from '../kit/Tabs.tsx'
import { TextArea } from '../kit/TextArea.tsx'
import { StatusChip } from '../kit/StatusChip.tsx'
import { G } from './detail/glyphs.ts'
import { PrLoading, Problem, copy, openUrl } from './PrStates.tsx'
import { Rise, SwapOnChange } from '../motion/kit.tsx'
import { SuccessCheck } from '../motion/SuccessCheck.tsx'
import { SendPopover } from './PrSend.tsx'
import { withoutFootnotes } from './markdown/footnotes.ts'
import { Changes, Timeline } from './PrTabs.tsx'
import { Guide } from './guide/Guide.tsx'
import { useReview, type Review } from './useReview.ts'
import { Sidebar } from './detail/Sidebar.tsx'
import { Summary, SIDEBAR_BREAKPOINT } from './detail/Summary.tsx'
import { actionFailure, actionKind, agentPrompt, failingNames, type ActionRequest } from './detail/model.ts'
import { readView, saveView, type PrSection } from './viewState.ts'
import { useFlash } from './detail/useFlash.ts'
import { focusActions } from './actions/store.ts'
import { prCall, usePullMachine } from './client.ts'
import { followPull, unfollowPull, useFollowing } from './follow.ts'
import { completeRun } from './knownPulls.ts'
import { openRunTarget } from './openRun.ts'
import { bitbucketPipeline, githubPull, resolveActions, reviewLink } from './tabTargets.ts'
import { RunDetail } from './actions/RunDetail.tsx'
import { errorMessage } from '../../../../packages/koko-client/src/problem.ts'
import { goPage } from '../nav/history.ts'
import { A } from '../motion/actionGlyphs.ts'

type Tab = PrSection
/** What a confirmation dialog is for: the merge and close of the verdict card, and "Check out in conversation" of the ⋯ menu. */
type Confirmation = { request: Extract<ActionRequest, { kind: 'merge' | 'close' }> | { kind: 'checkout' }; head: string }
const METHOD_WORDS = { squash: 'Squash merge', merge: 'Merge', rebase: 'Rebase and merge' } as const

export function Detail({ project, number, repo, onBack, width, onChanged, showBack = true, viewKey }: { viewKey?: string; project: Project; number: number; /** Group projects: the member repository the pull request is in. */ repo?: string; onBack: () => void; width: number; onChanged: () => void; showBack?: boolean }) {
  const t = useTheme()
  const machine = usePullMachine(project.id)
  const followTarget = { projectId: project.id, number, ...(repo ? { repo } : {}), ...(machine ? { machine } : {}) }
  const following = useFollowing(followTarget)
  const review = useReview(project.id, number, repo)
  const memberName = repo ? project.members?.find(m => m.path === repo)?.name ?? repo : undefined
  const { detail, loading, error } = review
  const [tab, setTab] = useState<Tab>(() => viewKey ? readView(viewKey).section : 'summary')
  // The file a Guide step asked Changes to open; the saved view carries it across unmounts too.
  const [guideFile, setGuideFile] = useState<string | undefined>(undefined)
  // A tab chosen by pointer rises in (`t-pane`); the keyboard shows it at once.
  const [paneIn, setPaneIn] = useState(false)
  const go = (next: Tab, byKey = false) => { if (next !== 'changes') setGuideFile(undefined); setTab(next); if (viewKey) saveView(viewKey, { section: next }); setPaneIn(!byKey && !getNav().keyboardNav) }
  const [merged, flashMerged] = useFlash()
  const [sendOpen, setSendOpen] = useState(false)
  const [reviewOpen, setReviewOpen] = useState(false)
  const [confirmation, setConfirmation] = useState<Confirmation | null>(null)
  // The request a card button is running, and whether the last one failed (its words are `review.actionError`).
  const [pending, setPending] = useState<ActionRequest | null>(null)
  // The head the header Approve is armed for; a new head disarms it.
  const [approveArmed, setApproveArmed] = useState<string | null>(null)
  const [approveFailed, setApproveFailed] = useState(false)
  const [cardFailed, setCardFailed] = useState(false)
  const [pipeline, setPipeline] = useState<{ runId: number; error?: unknown } | null>(null)
  const threads = useApp(s => s.threads)
  const settings = useComposer(s => s.settings)
  useEffect(() => { ensureLoaded() }, [])
  // Checking a member's pull request out into a conversation isn't supported yet.
  const linked = repo ? undefined : threads.find(th => th.machineId === machine && ownProjectId(th) === project.id && th.worktree?.branch === detail?.pull_request.head && !th.subagent && !th.delegation)
  const pr = detail?.pull_request
  const gitlab = isGitLabMergeRequest(pr?.url)
  const bitbucket = !!review.detail?.pull_request.url.startsWith('https://bitbucket.org/')
  const forge = gitlab ? 'GitLab' : bitbucket ? 'Bitbucket' : 'GitHub'
  const requestName = gitlab ? 'merge request' : 'pull request'
  // The Timeline is one history of comments, reviews and commits: its badge is their total (the comment count when GitHub gave no totals).
  const counts = detail?.timeline_counts
  const timelineTotal = counts ? counts.comments + counts.reviews + counts.commits : detail?.comment_count
  const assessment = useMemo(() => detail ? assessPullRequest(detail) : null, [detail])
  const groups = useMemo(() => detail ? groupChecks(detail.checks) : [], [detail])
  // One bounded follow-up per head: GitHub computes mergeability lazily (and again after an update). No polling loop.
  const [retried, setRetried] = useState<string | null>(null)
  const retryKey = detail ? `${detail.head_sha}:${detail.pull_request.state}` : null
  useEffect(() => {
    if (!assessment?.refetch || !retryKey || retried === retryKey) return
    const timer = setTimeout(() => { setRetried(retryKey); review.refresh() }, 1800)
    return () => clearTimeout(timer)
  }, [assessment?.refetch, retryKey, retried])
  const openConfirmation = (request: Confirmation['request']) => { if (detail) { setConfirmation({ request, head: detail.head_sha }); setCardFailed(false) } }
  const promptContext = detail && pr ? { number, title: pr.title, url: pr.url, head: pr.head, base: pr.base, sha: detail.head_sha } : null
  const busyThread = linked?.status === 'running' || linked?.status === 'awaiting-approval'
  /** An agent button: the conversation linked to this branch if there is one, else a new one; it opens when the prompt is sent. */
  const startAgent = (topic: 'conflicts' | 'checks' | 'feedback', subject: string[] = []) => {
    if (!promptContext || pending) return
    setCardFailed(false); setPending({ kind: 'agent', topic: 'conflicts' })
    void review.repair(linked?.id, agentPrompt(topic, promptContext, subject)).then(ok => { setPending(null); if (!ok) setCardFailed(true) })
  }
  const request = (next: ActionRequest) => {
    if (!detail || pending) return
    if (next.kind === 'agent') { startAgent(next.topic); return }
    if (next.kind === 'merge' || next.kind === 'close') { openConfirmation(next); return }
    setCardFailed(false); setPending(next)
    void review.submit(actionKind(next), detail.head_sha, undefined, next.kind === 'enable_auto_merge' ? { merge_method: next.method } : {}).then(ok => { setPending(null); if (ok) onChanged(); else setCardFailed(true) })
  }
  const requestChanges = detail?.reviews?.filter(r => r.state === 'CHANGES_REQUESTED').map(r => r.login) ?? []
  const approve = approveHeader(detail, review.draft)
  const approveArmedNow = approve.kind === 'approve' && approveArmed === detail?.head_sha
  useEffect(() => {
    if (!approveArmedNow) return
    const timer = setTimeout(() => setApproveArmed(null), 6000)
    return () => clearTimeout(timer)
  }, [approveArmedNow, approveArmed])
  const clickApprove = () => {
    if (!detail || review.busy) return
    if (!approveArmedNow) { setApproveArmed(detail.head_sha); setApproveFailed(false); return }
    setApproveArmed(null)
    // Against the shown head: the daemon refuses if the head moved meanwhile.
    void review.submit('approve', detail.head_sha).then(ok => { setApproveFailed(!ok); if (ok) onChanged() })
  }
  const side = detail && assessment && <Sidebar detail={detail} assessment={assessment} groups={groups} compact={width < SIDEBAR_BREAKPOINT} pending={pending} error={cardFailed && !confirmation ? `${actionFailure(review.actionError ?? 'The action failed')} Check the ${requestName} on ${forge} and try again.` : null} canAgent={!gitlab && !bitbucket && !repo && !busyThread && !!settings}
    onRequest={request} onFixChecks={() => startAgent('checks', failingNames(groups))} onFixGroup={(group: CheckGroup) => startAgent('checks', [group.label])} onAddressFeedback={() => startAgent('feedback', requestChanges)} onTimeline={() => go('timeline')}
    onOpenCheck={pr && detail ? async url => {
      // Only this pull request's own repository: a check that points elsewhere keeps its browser link.
      if (bitbucket) {
        const link = bitbucketPipeline(url)
        if (!link || link.remote !== reviewLink(pr.url)?.remote) return false
        try {
          // The daemon only reads the pipeline when it built the commit this check reports on.
          await prCall(project.id, 'github.actions.run', { project_id: project.id, ...(repo ? { repo } : {}), run_id: link.runId, head_sha: detail.head_sha }, machine)
          setPipeline({ runId: link.runId })
        } catch (error) {
          const message = errorMessage(error)
          if (/different commit|another repository/.test(message)) return false
          setPipeline({ runId: link.runId, error })
        }
        return true
      }
      const remote = githubPull(pr.url)?.remote
      const target = remote ? resolveActions(url, [{ projectId: project.id, ...(repo ? { repo } : {}), remote }]) : null
      const run = target && await completeRun(target, (id, method, params) => prCall(id, method, params, machine))
      if (run) openRunTarget(run)
      return !!run
    } : undefined}
    onOpenActions={pr && !bitbucket && !gitlab ? () => { goPage('pulls'); focusActions({ projectId: project.id, ...(repo ? { repo } : {}), branch: pr.head }) } : undefined} />
  return <div testId="pr-detail" style={{ ...column, flexGrow: 1, minHeight: 0 }}>
    <div style={{ ...row, flexWrap: 'wrap', gap: 6, minHeight: 46, paddingLeft: 12, paddingRight: 12, paddingTop: 4, paddingBottom: 4, borderBottomWidth: 1, borderColor: t.border }}>
      {showBack && <IconButton icon={A.backPulls} motion="backPulls" label="Back to pull requests" testId="pr-back" onClick={onBack} />}
      {/* Summary, Guide, Changes and Timeline are tabs (ADE-55 §2.7), not a segmented control. */}
      <div style={{ ...row, height: 38, flexShrink: 1, minWidth: 0 }}>
        <Tabs testId="pr-tab" minWidth={0} overflow={false} animate={false} underlineGap={9} active={tab} onSelect={(key) => go(key as Tab)}
          items={(['summary', 'guide', 'changes', 'timeline'] as const).map((key): TabsItem => ({
            key, label: key === 'summary' ? 'Summary' : key === 'guide' ? 'Guide' : key === 'changes' ? 'Changes' : 'Timeline', testId: `pr-tab-${key}`,
            ...(key === 'changes' && width >= 736 && pr?.additions != null && pr.deletions != null ? { extra: <div style={{ ...row, gap: 3 }}><Label color={t.green} size={12}>{`+${pr.additions}`}</Label><Label color={t.red} size={12}>{`−${pr.deletions}`}</Label></div> } : {}),
            ...(key === 'timeline' && width >= 480 && timelineTotal != null && (!gitlab || timelineTotal > 0) ? { detail: String(timelineTotal) } : {}),
          }))} />
      </div>
      <div style={{ flexGrow: 1 }} />
      {loading && <Spinner testId="pr-detail-spinner" size={14} />}
      {pr && <IconButton icon={N.external} motion="openBrowser" label="Open in browser" testId="pr-open-browser" onClick={() => openUrl(pr.url)} />}
      <div style={{ position: 'relative', display: 'flex' }}>
        <Menu testId="pr-more" align="end" trigger={() => <IconButton icon={A.menuPull} motion="menuPull" label="More actions" testId="pr-more-trigger" />}>
          <MenuItem id="refresh" testId="pr-refresh-detail" label="Refresh" disabled={loading} onSelect={review.refresh} />
          <MenuItem id="copy" testId="pr-copy-link" label="Copy link" disabled={!pr} onSelect={() => pr && copy(pr.url)} />
          <MenuItem id="github" testId="pr-open-github" label={`Open on ${forge}`} disabled={!pr} onSelect={() => pr && openUrl(pr.url)} />
          {(following || (detail && pr?.state === 'OPEN')) && <MenuCheckboxItem id="follow" testId="pr-follow" label="Follow for updates" checked={following} onCheckedChange={checked => checked && detail ? followPull(followTarget, detail) : unfollowPull(followTarget)} />}
          {detail && !repo && !gitlab && !bitbucket && <MenuSeparator />}
          {detail && !repo && !gitlab && !bitbucket && <MenuItem id="send" testId="pr-send" label="Send to agent…" onSelect={() => { setSendOpen(true); setReviewOpen(false) }} />}
          {detail && !repo && !bitbucket && !gitlab && pr?.state === 'OPEN' && <MenuItem id="checkout" testId="pr-checkout" label="Check out in conversation" disabled={review.busy || !linked || busyThread} onSelect={() => openConfirmation({ kind: 'checkout' })} />}
        </Menu>
        {sendOpen && detail && <SendPopover projectId={project.id} review={review} close={() => setSendOpen(false)} onTimeline={() => go('timeline')} onChanges={() => go('changes')} />}
      </div>
      {detail && <>
        {!gitlab && !bitbucket && approve.kind === 'approve' && (() => {
          const button = <div style={{ display: 'flex' }}><Button label={approveArmedNow ? 'Confirm approve?' : 'Approve'} testId="pr-approve" variant={assessment?.primary.kind === 'merge' ? 'secondary' : 'primary'} busy={review.busy} onBlur={() => setApproveArmed(null)} onClick={clickApprove}>{review.busy ? 'Approving…' : approveArmedNow ? 'Confirm approve?' : 'Approve'}</Button></div>
          return approve.note ? <Tip label={approve.note} side="bottom">{button}</Tip> : button
        })()}
        {!gitlab && !bitbucket && approve.kind === 'finish' && <Button label="Finish review" testId="pr-approve-finish" variant={assessment?.primary.kind === 'merge' ? 'secondary' : 'primary'} onClick={() => { setReviewOpen(true); setSendOpen(false) }}>Finish review</Button>}
        {!gitlab && !bitbucket && approve.kind === 'approved' && <StatusChip tone="success" icon={G.reviewOk} testId="pr-approved">Approved</StatusChip>}
        {!gitlab && !bitbucket && approve.kind === 'you-approved' && <Tip label={approve.note} side="bottom"><div testId="pr-you-approved" tabIndex={0} role="status" aria-label={`You approved. ${approve.note}`} style={{ display: 'flex', borderRadius: 6 }}><StatusChip tone="neutral" icon={G.reviewOk}>You approved</StatusChip></div></Tip>}
        {approveFailed && review.actionError && <div testId="pr-approve-error"><Label color={t.red} size={12}>{actionFailure(review.actionError)}</Label></div>}
        <div style={{ position: 'relative', display: 'flex' }}>{approve.kind !== 'finish' && <Button label="Review" testId="pr-review" icon={REVIEW_ICON} motion="reviewPull" chevron={width >= 672} onClick={() => { setReviewOpen(!reviewOpen); setSendOpen(false) }}>{width < 672 ? undefined : review.draft.inline.length ? `Review ${review.draft.inline.length}` : 'Review'}</Button>}{reviewOpen && <ReviewPopover review={review} close={() => setReviewOpen(false)} onChanged={onChanged} />}</div>
        {merged && <div testId="pr-merged" style={{ ...row, gap: 6, height: 28, paddingLeft: 10, paddingRight: 10 }}><SuccessCheck size={16} color={t.prMerged} /><Label color={t.prMerged} size={14}>Merged</Label></div>}
      </>}
    </div>
    {error && <div style={{ padding: 24 }}><Problem error={error} projectId={project.id} noun="this pull request" refresh={review.refresh} /></div>}
    {!detail && !error && <div style={{ padding: 24 }}><PrLoading label={`Loading ${requestName}…`} /></div>}
    {detail && <Rise key={tab} kind="pane" play={paneIn} style={{ flexGrow: 1, minHeight: 0 }}>{tab === 'summary' ? <Summary viewKey={viewKey} detail={detail} projectId={project.id} {...(repo ? { repo } : {})} repoName={memberName ?? project.name} width={width} side={side} renameError={review.renameError} onRename={async title => { const ok = await review.rename(title); if (ok) onChanged(); return ok }} /> : tab === 'guide' ? <Guide viewKey={viewKey} projectId={project.id} number={number} repo={repo} headSha={detail.head_sha} onOpenFile={path => { setGuideFile(path); if (viewKey) saveView(viewKey, { file: path }); go('changes') }} /> : tab === 'changes' ? <Changes viewKey={viewKey} initialFile={guideFile} projectId={project.id} number={number} repo={repo} review={review} compact={width < 700} /> : <Timeline viewKey={viewKey} projectId={project.id} number={number} repo={repo} review={review} onSend={() => { setSendOpen(true); setReviewOpen(false) }} />}</Rise>}
    {pipeline && detail && <Dialog testId="pr-pipeline" width={920} onClose={() => setPipeline(null)}>
      <div style={{ height: 620, display: 'flex', flexDirection: 'column' }}>
        {pipeline.error
          ? <><DialogHeader title="Pipeline" onClose={() => setPipeline(null)} /><div style={{ padding: 24 }}><Problem error={pipeline.error} projectId={project.id} noun="this pipeline" refresh={() => { const runId = pipeline.runId; setPipeline(null); void prCall(project.id, 'github.actions.run', { project_id: project.id, ...(repo ? { repo } : {}), run_id: runId, head_sha: detail.head_sha }, machine).then(() => setPipeline({ runId }), error => setPipeline({ runId, error })) }} /></div></>
          : <RunDetail key={pipeline.runId} target={{ projectId: project.id, ...(repo ? { repo } : {}) }} runId={pipeline.runId} usual={null} width={920} height={620} showBack visible onBack={() => setPipeline(null)} backLabel="Back to pull request" headSha={detail.head_sha} onActive={() => {}} onChanged={() => { review.refresh(); onChanged() }} onOpenRun={runId => setPipeline({ runId })} />}
      </div>
    </Dialog>}
    {confirmation && detail && <ConfirmDialog confirmation={confirmation} number={number} base={pr?.base} linkedTitle={linked?.title} review={review} close={() => setConfirmation(null)} onDone={(request) => { if (request.kind === 'merge') flashMerged(); setConfirmation(null); onChanged() }} linkedId={linked?.id} />}
  </div>
}

/** Merge, close and checkout ask first. "Merge anyway" (an admin merge past the branch rules) says so and is the destructive style. */
function ConfirmDialog({ confirmation, number, base, linkedTitle, linkedId, review, close, onDone }: { confirmation: Confirmation; number: number; base?: string; linkedTitle?: string; linkedId?: string; review: Review; close: () => void; onDone: (request: Confirmation['request']) => void }) {
  const t = useTheme()
  const r = confirmation.request
  const gitlab = isGitLabMergeRequest(review.detail?.pull_request.url)
  const requestName = gitlab ? 'merge request' : 'pull request'
  const bitbucket = !!review.detail?.pull_request.url.startsWith('https://bitbucket.org/')
  const forge = gitlab ? 'GitLab' : bitbucket ? 'Bitbucket' : 'GitHub'
  const admin = r.kind === 'merge' && r.admin
  const anyway = admin || (r.kind === 'merge' && !!r.anyway)
  const label = r.kind === 'merge' && anyway ? 'Merge anyway' : (r.kind === 'merge' ? 'Merge ' : r.kind === 'close' ? 'Close ' : 'Check out ') + requestName
  const description = r.kind === 'merge'
    ? admin ? `#${number} doesn't meet the branch rules yet. Merging it as an administrator skips them and cannot be undone. ${METHOD_WORDS[r.method ?? 'squash']} at the reviewed head into ${base}.`
      : anyway ? `Some checks on #${number} failed or are still running. The branch rules don't require them, but a merge cannot be undone. ${METHOD_WORDS[r.method ?? 'squash']} at the reviewed head into ${base}.` : `${METHOD_WORDS[r.method ?? 'squash']} #${number} at the reviewed head into ${base}. The branch stays available.`
    : r.kind === 'close' ? `Close #${number} on ${forge}. Its branch and your drafts remain available.`
    : `Check out #${number} in ${linkedTitle ?? 'the linked conversation'}. Running work, dirty files and open terminals block checkout.`
  const submit = () => { void review.submit(r.kind, confirmation.head, r.kind === 'checkout' ? linkedId : undefined, r.kind === 'merge' ? { merge_method: r.method, ...(r.admin ? { admin: true } : {}) } : {}).then(ok => { if (ok) onDone(r) }) }
  return <Dialog instant={getNav().keyboardNav} testId="pr-confirm" onClose={() => { if (!review.busy) close() }}><DialogHeader title={label + "?"} description={description} onClose={() => { if (!review.busy) close() }} />{review.actionError && <div style={{ padding: 16 }}><Label color={t.red}>{`${actionFailure(review.actionError)} Your draft is kept.`}</Label></div>}<div style={{ ...row, justifyContent: 'flex-end', gap: 8, padding: 16 }}><Button size="lg" disabled={review.busy} onClick={close}>Cancel</Button><Button size="lg" variant={anyway || r.kind === 'close' ? 'destructive' : 'primary'} testId="pr-confirm-submit" disabled={review.busy} onClick={submit}>{review.busy ? 'Working…' : label}</Button></div></Dialog>
}

function ReviewPopover({ review, close, onChanged }: { review: Review; close: () => void; onChanged: () => void }) {
  const t = useTheme(); const [verdict, setVerdict] = useState<'comment' | 'approve' | 'request_changes'>('comment')
  const { draft, detail, busy } = review
  const stale = detail ? reviewDraftIsStale(draft, detail.head_sha) : false
  const empty = !draft.body.trim() && !draft.inline.length
  const gitlab = isGitLabMergeRequest(detail?.pull_request.url)
  const bitbucket = detail?.pull_request.url.startsWith('https://bitbucket.org/')
  const isOpen = detail?.pull_request.state === 'OPEN'
  const unavailable = (value: typeof verdict) => review.draftUnreadable || (value !== 'comment' &&
    (gitlab || (bitbucket && !empty) || !isOpen || stale || (value === 'request_changes' && !bitbucket && empty)))
  const effective = unavailable(verdict) ? 'comment' : verdict
  const submitLabel = effective === 'approve' ? 'Approve' : effective === 'request_changes' ? 'Request changes' : `Post comment${draft.inline.length ? ` and ${draft.inline.length} inline ${draft.inline.length === 1 ? 'draft' : 'drafts'}` : ''}`
  return <PopupLayer still={getNav().keyboardNav || REDUCED_MOTION} testId="pr-review-popover" side="bottom" align="end" sideOffset={6} tabIndex={0} onMouseDownOutside={close} onKeyDown={e => { if (e.key === 'escape') close() }} style={{ ...popoverStyle(t), ...column, width: 416, padding: 16, gap: 8 }}>
    <div style={column}><Label color={t.text} size={14} lineHeight={21} weight={500}>Review</Label><Label color={t.textSecondary} size={13} lineHeight={19.5}>Drafts stay here until {gitlab ? 'GitLab' : bitbucket ? 'Bitbucket' : 'GitHub'} accepts them.</Label></div>
    {review.draftUnreadable && <div style={{ ...column, gap: 8 }}><Label color={t.warning} size={14}>This saved draft could not be restored. Editing is off so the saved copy stays as it is.</Label><Button size="sm" disabled={busy} onClick={() => review.discardUnreadableDraft()}>Discard saved draft</Button></div>}
    {stale && !review.draftUnreadable && detail && <div style={{ ...column, gap: 8 }}><Label color={t.warning} size={14}>{`This draft refers to commit ${draft.sourceHead?.slice(0, 8) ?? 'unknown'}. The current commit is ${detail.head_sha.slice(0, 8)}. Review its changes before reusing your text. Inline comments need new line anchors.`}</Label><Button size="sm" disabled={busy || !!draft.inline.length || !!draft.pendingInline} onClick={() => review.saveDraft(reuseReviewDraftText(draft, detail.head_sha))}>Use draft text for current commit</Button><Button size="sm" disabled={busy} onClick={() => review.saveDraft(clearReviewDraft(draft))}>Clear review draft</Button></div>}
    {draft.inline.length > 0 && <div style={{ ...column, gap: 4 }}><Label color={t.textSecondary} size={13}>{`${draft.inline.length} inline ${draft.inline.length === 1 ? 'comment' : 'comments'}`}</Label><virtual-list estimatedItemHeight={48} style={{ height: Math.min(144, draft.inline.length * 48) }}>{draft.inline.map((c, i) => <div key={`${i}:${c.path}`} style={{ ...row, paddingTop: 4, paddingBottom: 4 }}><Label color={t.textSecondary} size={13} truncate style={{ flexGrow: 1 }}>{`${c.path}:${c.line} · ${withoutFootnotes(c.body)}`}</Label><Button variant="ghost" size="sm" disabled={review.draftUnreadable} onClick={() => review.updateDraft({ inline: draft.inline.filter((_, j) => i !== j) })}>Remove draft</Button></div>)}</virtual-list></div>}
    <Label color={t.textSecondary} size={13}>Summary</Label><TextArea label="Review summary" testId="pr-review-body" disabled={review.draftUnreadable} value={draft.body} onChange={v => review.updateDraft({ body: v.slice(0, 65536) })} minRows={4} maxRows={6} />
    <div role="radiogroup" aria-label="Review type" style={{ ...column, gap: 2 }}>{([['comment', 'Comment', 'Post feedback without a verdict.'], ['approve', 'Approve', 'Approve these changes.'], ['request_changes', 'Request changes', 'Block merging until these are addressed.']] as const).map(([value, label, hint]) => {
      const disabled = unavailable(value)
      return <RadioRow key={value} testId={`pr-verdict-${value}`} checked={effective === value} title={label} description={hint} disabled={disabled} onSelect={() => setVerdict(value)} />
    })}</div>
    {approvalNote(detail) && <div testId="pr-approval-note"><Label color={t.textSecondary} size={13}>{approvalNote(detail)}</Label></div>}
    {review.actionError && <Label color={t.red} size={14}>{`${review.actionError} Your draft is kept.`}</Label>}
    <div style={{ ...row, justifyContent: 'flex-end', gap: 8 }}><Button variant="ghost" onClick={close}>Cancel</Button><Button testId="pr-review-submit" variant="primary" disabled={busy || stale || review.draftUnreadable || (effective !== 'approve' && !(bitbucket && effective === 'request_changes') && empty)} onClick={() => { void review.submit(effective).then(ok => { if (ok) { close(); onChanged() } }) }}>{busy ? 'Submitting…' : submitLabel}</Button></div>
  </PopupLayer>
}
