import { problemLine } from '../problems/describe.ts'
import { useCallback, useEffect, useRef, useState } from 'react'
import { asError, problemOf } from '../../../../packages/koko-client/src/problem.ts'
import { NEGATIVE_CACHE_MAX_ENTRIES, permanentMissKind, sharedNegativeCache } from '../../../../packages/koko-client/src/negativeCache.ts'
import { activeEnvironment } from '../shell/environment.ts'
import { afterReviewSubmission, assertReviewDraftHead, bindReviewDraft, emptyReviewDraft, repairReviewPrompt, restoreReviewDraft, type ReviewDraft } from '@/state/prReviewModel'
import type { MergeMethod, PrActionKind, PrDetailResult, PrPageKind, PrPageResult } from '../../../../packages/koko-client/src/types.ts'
import { load, save as persist } from './persist.ts'
import { getData } from '../composer/store.ts'
import { openThread } from '../nav/history.ts'
import { refreshLists, useApp } from '../state.ts'
import { useMachines } from '../machines/index.ts'
import { prCall, prClient, pullProjectKey, usePullMachine } from './client.ts'

const details = new Map<string, PrDetailResult>()
/** The exact failure behind each remembered permanent miss, so a served miss reads like the probe that found it. */
const misses = new Map<string, Error>()

/** `repo`: the member repository of a group project the pull request is in. */
export function useReview(projectId: string, number: number, repo?: string) {
  const machine = usePullMachine(projectId)
  const projectKey = pullProjectKey(projectId, machine)
  const key = `pulls.draft.${projectKey}${repo ? `.${repo}` : ''}.${number}`
  const member = repo ? { repo } : {}
  const connection = useApp(s => s.status)
  useMachines() // A remote project's reconnect retries its active review.
  const client = prClient(projectId, machine)
  const detailKey = `${projectKey}/${repo ?? ''}:${number}`
  const [detail, setDetail] = useState<PrDetailResult | null>(() => details.get(detailKey) ?? null)
  const [loading, setLoading] = useState(false)
  const [error, setError] = useState<Error | null>(null)
  const [revision, refresh] = useState(0)
  // A refresh the user asked for bypasses the remembered miss below; a remount and a reconnect do not (#479).
  const explicitRefresh = useRef(false)
  const manualRefresh = () => { explicitRefresh.current = true; refresh(n => n + 1) }
  const [restored] = useState(() => restoreReviewDraft(load(key, null)))
  const [draft, setDraft] = useState(restored.draft)
  const draftRef = useRef(draft)
  // A stored draft that could not be fully restored stays read-only: saving
  // the partial copy would overwrite the stored text for good. Only an
  // explicit discard clears it.
  const [draftUnreadable, setDraftUnreadable] = useState(restored.unreadable)
  const unreadableRef = useRef(restored.unreadable)
  const [busy, setBusy] = useState(false)
  const submitting = useRef(false)
  const [actionError, setActionError] = useState<string | null>(null)
  const [renameError, setRenameError] = useState<string | null>(null)
  const alive = useRef(true)
  useEffect(() => { alive.current = true; return () => { alive.current = false } }, [])
  const save = useCallback((next: ReviewDraft) => {
    if (unreadableRef.current) return
    draftRef.current = next
    // The shared shell store owns debouncing and environment scoping.
    persist(key, next)
    if (alive.current) setDraft(next)
  }, [key])
  const updateDraft = (patch: Partial<ReviewDraft>) => save(bindReviewDraft(draftRef.current, patch, detail?.head_sha ?? null))
  const discardUnreadableDraft = () => {
    unreadableRef.current = false
    setDraftUnreadable(false)
    save(emptyReviewDraft())
  }
  const lastDetailKey = useRef<string | null>(null)
  useEffect(() => {
    if (connection !== 'open') return
    // Opening another pull request is the user asking; the first read, a remount and a reconnect are not.
    // A deleted or denied pull request answers the same way to all of those, so its permanent miss is
    // remembered for the shared window instead of re-probed (#479).
    const explicit = explicitRefresh.current || (lastDetailKey.current !== null && lastDetailKey.current !== detailKey)
    explicitRefresh.current = false
    lastDetailKey.current = detailKey
    const account = activeEnvironment().id
    const missKey = `pr-detail:${detailKey}`
    if (sharedNegativeCache.lookup(account, missKey, explicit)) {
      const remembered = misses.get(missKey)
      if (remembered) { setError(remembered); setLoading(false); return }
    }
    const probe = sharedNegativeCache.begin(account)
    let canceled = false
    setLoading(true)
    void prCall(projectId, 'github.pr.detail', { project_id: projectId, number, ...member }, machine).then(next => {
      if (activeEnvironment().id === account) { sharedNegativeCache.forget(account, missKey); misses.delete(missKey) }
      if (!canceled) {
        const known = details.get(detailKey)
        const value = known && JSON.stringify(known) === JSON.stringify(next) ? known : next
        details.delete(detailKey); details.set(detailKey, value)
        while (details.size > 8) details.delete(details.keys().next().value!)
        setDetail(value); setError(null); setLoading(false)
      }
    }, e => {
      // A rate limit reaches clients as a permission problem; it is transient and never remembered.
      const miss = problemOf(e)?.subject === 'gh_rate_limit' ? null : permanentMissKind(e)
      if (miss) {
        if (sharedNegativeCache.record(probe, missKey, miss)) {
          misses.delete(missKey); misses.set(missKey, asError(e))
          while (misses.size > NEGATIVE_CACHE_MAX_ENTRIES) misses.delete(misses.keys().next().value!)
        }
      } else if (activeEnvironment().id === account) { sharedNegativeCache.forget(account, missKey); misses.delete(missKey) }
      if (!canceled) { setError(asError(e)); setLoading(false) }
    })
    return () => { canceled = true }
  }, [projectId, number, repo, revision, connection, client, detailKey])
  /** `options`: `merge` and `enable_auto_merge` take a method; `merge` may be an admin merge ("Merge anyway"). */
  const submit = async (action: PrActionKind, confirmedHead?: string, threadId?: string, options: { merge_method?: MergeMethod; admin?: boolean } = {}): Promise<boolean> => {
    if (!detail || submitting.current || !prClient(projectId, machine)) return false
    const submitted = draftRef.current
    const review = ['comment', 'approve', 'request_changes'].includes(action)
    if (review && unreadableRef.current) { setActionError('This saved draft could not be restored, so it was not sent. Discard it in the review panel to start a new draft.'); return false }
    try {
      if (confirmedHead && confirmedHead !== detail.head_sha) throw new Error('The pull request changed while this confirmation was open. Cancel, review the current changes and open the action again.')
      if (review) assertReviewDraftHead(submitted, detail.head_sha)
      submitting.current = true; setBusy(true); setActionError(null)
      await prCall(projectId, 'github.pr.action', { project_id: projectId, number, action, head_sha: detail.head_sha, body: submitted.body, inline_comments: review ? submitted.inline : [], ...(threadId ? { thread_id: threadId } : {}), ...options, ...member }, machine)
      if (review) save(afterReviewSubmission(draftRef.current, submitted))
      if (alive.current) refresh(n => n + 1)
      return true
    } catch (e) { if (alive.current) setActionError(problemLine(e, { action: review ? 'send your review' : 'update the pull request' })); return false }
    finally { submitting.current = false; if (alive.current) setBusy(false) }
  }
  /** `prompt`: an agent button's own text (fix a check, address feedback, resolve conflicts): it ignores the review draft and leaves it as it was. */
  const agentThread = useRef<string | undefined>(undefined)
  const repair = async (linkedId?: string, prompt?: string): Promise<boolean> => {
    const settings = getData().settings
    const client = prClient(projectId, machine)
    if (!detail || !settings || !client || submitting.current) return false
    try {
      // Refused before a thread exists, so a member pull request leaves no orphan chat.
      if (repo) throw new Error("A pull request of a group project can't be checked out into a chat yet. Open that repository as its own project.")
      if (!prompt && unreadableRef.current) throw new Error('This saved draft could not be restored. Discard it in the review panel to start a new draft.')
      if (!prompt) assertReviewDraftHead(draftRef.current, detail.head_sha)
      const submitted = draftRef.current
      const text = prompt ?? repairReviewPrompt(number, detail.pull_request.title, detail.pull_request.url, detail.head_sha, submitted)
      submitting.current = true; setBusy(true); setActionError(null)
      let target = prompt ? linkedId ?? agentThread.current : submitted.threadId === 'new' ? undefined : submitted.threadId ?? linkedId
      if (!target) {
        const created = await client.call('threads.create', {
          project_id: projectId,
          provider: { kind: settings.default_provider, instance: 'default' },
          permission_mode: settings.default_permission_mode,
          use_worktree: true,
        })
        target = created.id
        // Preserve the created identity before checkout: retry reuses it.
        if (prompt) agentThread.current = target
        else save({ ...draftRef.current, threadId: target })
      }
      await client.call('github.pr.action', { project_id: projectId, number, action: 'checkout', thread_id: target, head_sha: detail.head_sha, for_repair: true, ...member })
      await client.call('threads.send', { thread_id: target, message: { parts: [{ type: 'text', text }] } })
      await refreshLists()
      openThread(target, machine)
      return true
    } catch (e) { if (alive.current) setActionError(problemLine(e, { action: 'start the repair' })); return false }
    finally { submitting.current = false; if (alive.current) setBusy(false) }
  }
  /**
   * Rename in place: the new title shows at once, the detail refetches after
   * the host accepts (another client may have renamed meanwhile), and a
   * refusal rolls back to the old title with the reason in `renameError`.
   */
  const rename = async (title: string): Promise<boolean> => {
    if (!detail || submitting.current || !prClient(projectId, machine)) return false
    const previous = detail
    submitting.current = true; setRenameError(null)
    const optimistic = { ...detail, pull_request: { ...detail.pull_request, title } }
    details.set(detailKey, optimistic); if (alive.current) setDetail(optimistic)
    try {
      await prCall(projectId, 'github.pr.action', { project_id: projectId, number, action: 'rename', title, ...member }, machine)
      if (alive.current) refresh(n => n + 1)
      return true
    } catch (e) {
      details.set(detailKey, previous)
      if (alive.current) { setDetail(previous); setRenameError(problemLine(e, { action: 'rename the pull request' })) }
      return false
    } finally { submitting.current = false }
  }
  return { detail, loading, error, refresh: manualRefresh, revision, draft, draftUnreadable, discardUnreadableDraft, updateDraft, saveDraft: save, busy, actionError, renameError, submit, repair, rename }
}

/** Page data is tagged by source and page so stale replies cannot replace a tab. */
export function usePage(projectId: string, number: number, kind: PrPageKind, page: number, revision: number, head: string | undefined, enabled = true, repo?: string) {
  const [state, setState] = useState<{ key: string; data?: PrPageResult; error?: unknown } | null>(null)
  const connection = useApp(s => s.status)
  const key = `${projectId}${repo ? `/${repo}` : ''}:${number}:${kind}:${page}:${revision}:${head}:${connection}`
  useEffect(() => {
    if (!enabled || !head || connection !== 'open') return
    let canceled = false
    void prCall(projectId, 'github.pr.page', { project_id: projectId, number, kind, page, ...(repo ? { repo } : {}) }).then(data => { if (!canceled) setState({ key, data }) }, e => { if (!canceled) setState({ key, error: e }) })
    return () => { canceled = true }
  }, [key, projectId, number, repo, kind, page, enabled, head, connection])
  return { data: state?.key === key ? state.data : undefined, error: state?.key === key ? state.error : undefined }
}
export type Review = ReturnType<typeof useReview>
