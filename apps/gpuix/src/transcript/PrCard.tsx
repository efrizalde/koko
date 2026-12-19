// A pull request the turn created or pushed to (`pull_request_linked`, #297 §6), drawn under the turn like the edited-files card:
// a state tile (GitHub's glyph in the state's colour), the title and number, then one line of facts that reads at a glance (the
// checks as a segmented bar, the review as a glyph, the diff size and the branch), and the pull request page's main actions. The pull request is read
// with `github.pr.detail` from the project that owns its repository, once per card mount, and kept per pull request so a
// remounted row (virtual list, reload) draws at once. It reads again when a row mounts or the window shows after a minute,
// on Try again, and after a merge.
import { memo, useEffect, useMemo, useRef, useState, useSyncExternalStore } from 'react'
import { assessPullRequest, checksBrief, checksDotLabel, PR_STATE_WORDS, resolvePrStateKind, type PrStateKind } from '../../../../packages/koko-client/src/pullRequests.ts'
import { asError } from '../../../../packages/koko-client/src/problem.ts'
import type { MergeMethod, PrChecksSummary, PrDetailResult, PullRequestLink } from '../../../../packages/koko-client/src/types.ts'
import { Button } from '../kit/Button.tsx'
import { SplitButton } from '../kit/SplitButton.tsx'
import { IconButton } from '../kit/IconButton.tsx'
import { GlassEdge } from '../kit/GlassEdge.tsx'
import { glyph, Icon } from '../icons.tsx'
import { popTransform } from '../kit/Pop.tsx'
import { Skeleton } from '../kit/Skeleton.tsx'
import { Dialog, DialogHeader, MenuItem } from '../nav/overlay.tsx'
import { eventHint, eventShown, useEventDensity } from './eventLines.ts'
import { WavyRow } from './WavyLine.tsx'
import { getNav } from '../nav/store.ts'
import { raisedRim, useGlass } from '../platform/glass.ts'
import { onWindowVisibility } from '../native/visibility.ts'
import { problemLine } from '../problems/describe.ts'
import { ProblemLine } from '../problems/Line.tsx'
import { prCall } from '../pulls/client.ts'
import { G } from '../pulls/detail/glyphs.ts'
import { DiffStat } from '../pulls/list/parts.tsx'
import { knownPullTarget } from '../pulls/OpenPullRequest.tsx'
import { openPullTab } from '../pulls/openTab.ts'
import { openUrl } from '../pulls/PrStates.tsx'
import type { PrTarget } from '../pulls/tabTargets.ts'
import { useApp, usePaneAccess } from '../state.ts'
import { FONT_MONO, over, type Theme } from '../theme.ts'
import { openTabFromPane } from '../tabs/open.ts'
import { ink, Label, useTheme } from '../ui.tsx'
import { alpha, fg, muted, TEXT } from './kit.tsx'

const EXTERNAL = glyph('link-square-02')
const BRANCH = glyph('git-branch')
const STATE_GLYPHS: Record<PrStateKind, string> = { open: glyph('git-pull-request'), draft: glyph('git-pull-request-draft'), conflicts: G.conflict, merged: glyph('git-merge'), closed: glyph('git-pull-request-closed') }
/** A card shows what it read up to this long ago before it reads again. */
const FRESH_MS = 60_000
const KEPT = 32

type Entry = { target: PrTarget | null; detail?: PrDetailResult; error?: Error; at: number }
const cache = new Map<string, Entry>()
const cacheListeners = new Set<() => void>()
const subscribeCache = (listener: () => void) => { cacheListeners.add(listener); return () => { cacheListeners.delete(listener) } }
const keyOf = (link: PullRequestLink) => `${link.owner.toLowerCase()}/${link.repo.toLowerCase()}#${link.number}`
function remember(key: string, entry: Entry) {
  cache.delete(key); cache.set(key, entry)
  while (cache.size > KEPT) cache.delete(cache.keys().next().value!)
  for (const listener of cacheListeners) listener()
}

export function setPullDetailForTest(link: PullRequestLink, detail: PrDetailResult) {
  remember(keyOf(link), { target: null, detail, at: Date.now() })
}

export function resetPullCacheForTest() {
  cache.clear()
  for (const listener of cacheListeners) listener()
}

/** The pull request behind `link`: its owning project (null when no known project has the repository) and its detail. */
function usePull(link: PullRequestLink) {
  const key = keyOf(link)
  const connection = useApp(s => s.status)
  const [entry, setEntry] = useState<Entry | undefined>(() => cache.get(key))
  const [revision, setRevision] = useState(0)
  useEffect(() => {
    if (connection !== 'open') return
    const known = cache.get(key)
    if (known && revision === 0 && Date.now() - known.at < FRESH_MS) { setEntry(known); return }
    let live = true
    void (async () => {
      const target = known?.target ?? await knownPullTarget(link.url).catch(() => null)
      let next: Entry = { target, at: Date.now() }
      if (target) {
        try {
          const detail = await prCall(target.projectId, 'github.pr.detail', { project_id: target.projectId, number: target.number, ...(target.repo ? { repo: target.repo } : {}) })
          // An unchanged answer keeps the old object, so the row does not redraw.
          next = { ...next, detail: known?.detail && JSON.stringify(known.detail) === JSON.stringify(detail) ? known.detail : detail }
        } catch (e) { next = { ...next, detail: known?.detail, error: asError(e) } }
      }
      remember(key, next)
      if (live) setEntry(next)
    })()
    return () => { live = false }
  }, [key, revision, connection])
  // Back in the window after a while: read again (GitHub sends Koko no change events).
  useEffect(() => onWindowVisibility(visible => {
    const known = cache.get(key)
    if (visible && known && Date.now() - known.at >= FRESH_MS) setRevision(n => n + 1)
  }), [key])
  return { entry, refresh: () => setRevision(n => n + 1) }
}

/** The state's colour, as the pull requests page draws it: open green, merged in the link colour, conflicts red, draft and closed quiet. */
function stateColor(t: Theme, kind: PrStateKind): string {
  return kind === 'open' ? t.green : kind === 'merged' ? t.link : kind === 'conflicts' ? t.red : t.textSecondary
}

/** How often a known state changed while this card was shown; the first answer (null → open) is not a change. */
function useStateChanges(kind: PrStateKind | null): number {
  const last = useRef(kind)
  const changes = useRef(0)
  if (kind && last.current && kind !== last.current) changes.current++
  if (kind) last.current = kind
  return changes.current
}

/** The leading tile: the state's glyph on its own tint. It pops once when the state changes while the card is shown (a merge). */
function StateTile({ kind }: { kind: PrStateKind | null }) {
  const t = useTheme()
  const pops = useStateChanges(kind)
  const pop = pops ? popTransform() : undefined
  const paint = pop ? { ...pop, generation: pops } : { initial: false as const, animate: { scale: 1, opacity: 1 }, transition: { duration: 0 }, generation: 0 }
  const color = kind ? stateColor(t, kind) : t.textTertiary
  return <div testId="pr-card-state" paintTransform={paint} style={{ width: 32, height: 32, flexShrink: 0, borderRadius: 8, display: 'flex', alignItems: 'center', justifyContent: 'center', backgroundColor: kind ? alpha(color, t.variant === 'dark' ? 0.16 : 0.12) : ink(t, 0.06) }}>
    <Icon source={STATE_GLYPHS[kind ?? 'open']} size={17} color={color} />
  </div>
}

const BUCKET_ORDER = ['failed', 'pending', 'passed', 'skipped'] as const

/** The checks as a short segmented bar (one segment per bucket, sized by its count) and two or three words. Nothing when none ran. */
function Checks({ summary }: { summary: PrChecksSummary | undefined }) {
  const t = useTheme()
  const brief = checksBrief(summary)
  if (!summary || !brief) return null
  const colors = { failed: t.red, pending: t.warning, passed: t.green, skipped: ink(t, 0.22) }
  return <div testId="pr-card-checks" aria-label={checksDotLabel(summary)} style={{ display: 'flex', alignItems: 'center', gap: 6, flexShrink: 0 }}>
    <div style={{ display: 'flex', width: 30, height: 4, gap: 1.5 }}>
      {BUCKET_ORDER.filter(b => summary[b] > 0).map(b => <div key={b} style={{ flexGrow: summary[b], flexBasis: 0, height: 4, borderRadius: 2, backgroundColor: colors[b] }} />)}
    </div>
    <Label color={brief.outcome === 'failed' ? t.red : brief.outcome === 'pending' ? t.warning : t.textSecondary} size={12} lineHeight={16} weight={brief.outcome === 'failed' ? 500 : 400}>{brief.label}</Label>
  </div>
}

const REVIEW = {
  APPROVED: { glyph: G.reviewOk, word: 'Approved', tone: 'green' },
  CHANGES_REQUESTED: { glyph: G.reviewX, word: 'Changes requested', tone: 'red' },
  REVIEW_REQUIRED: { glyph: G.message, word: 'Needs review', tone: 'quiet' },
} as const

function Review({ decision }: { decision: string | undefined }) {
  const t = useTheme()
  const review = REVIEW[(decision ?? '').toUpperCase() as keyof typeof REVIEW]
  if (!review) return null
  const color = review.tone === 'green' ? t.green : review.tone === 'red' ? t.red : t.textTertiary
  return <div testId="pr-card-review" style={{ display: 'flex', alignItems: 'center', gap: 4, flexShrink: 0 }}>
    <Icon source={review.glyph} size={13} color={color} />
    <Label color={t.textSecondary} size={12} lineHeight={16}>{review.word}</Label>
  </div>
}

/** `head → base` with the branch glyph, quiet and the first thing to give way. */
function Branches({ head, base }: { head: string; base: string }) {
  const t = useTheme()
  return <div style={{ display: 'flex', alignItems: 'center', gap: 4, flexShrink: 1, minWidth: 0 }}>
    <Icon source={BRANCH} size={12} color={t.textTertiary} />
    <Label color={t.textTertiary} size={11.5} lineHeight={16} font={FONT_MONO} truncate style={{ flexShrink: 1, minWidth: 0 }}>{`${head} → ${base}`}</Label>
  </div>
}

export const PrCard = memo(function PrCard({ link }: { link: PullRequestLink }) {
  const t = useTheme()
  const g = useGlass()
  const pane = usePaneAccess()
  const { entry, refresh } = usePull(link)
  const [confirming, setConfirming] = useState(false)
  const [picked, setPicked] = useState<MergeMethod | null>(null)
  const detail = entry?.detail
  const pr = detail?.pull_request
  const target = entry?.target ?? null
  const assessment = useMemo(() => detail ? assessPullRequest(detail) : null, [detail])
  const canMerge = !!detail && pr?.state === 'OPEN' && assessment?.primary.kind === 'merge' && detail.viewer?.can_merge !== false
  // Every method is listed; the ones the repository turns off are shown but can't be picked (all are offered when GitHub names none).
  const allowed = detail?.viewer?.merge_methods ?? []
  const method: MergeMethod = picked && (allowed.length === 0 || allowed.includes(picked)) ? picked : assessment?.primary.method ?? 'squash'
  const pick = (m: MergeMethod) => { setPicked(m); setConfirming(true) }
  const kind = pr ? resolvePrStateKind(pr, detail?.merge_state_status ?? pr.merge_state_status) : null
  const border = t.variant === 'dark' ? alpha(t.borderLight, 0.55) : t.borderLight
  const radius = 10.4
  const title = pr?.title ?? `${link.owner}/${link.repo}`
  const loading = !pr && !entry?.error
  return (
    <div testId="pr-card" style={{ position: 'relative', display: 'flex', flexDirection: 'column', marginTop: 8, marginBottom: 4, borderRadius: radius, overflow: 'hidden', borderWidth: 1, borderColor: raisedRim(g, border), backgroundColor: g.on ? g.raised : undefined }}>
      <GlassEdge radius={radius} color={g.highlight} />
      <div style={{ display: 'flex', alignItems: 'center', gap: 10, paddingLeft: 10, paddingRight: 8, paddingTop: 9, paddingBottom: 9, backgroundColor: g.on ? g.band : over(alpha(t.codeSurface, 0.4), t.surface) }}>
        <StateTile kind={kind} />
        <div style={{ display: 'flex', flexDirection: 'column', gap: 3, flexGrow: 1, flexShrink: 1, minWidth: 0 }}>
          <div role="link" testId={`pr-card-title-${keyOf(link)}`} onClick={e => {
            if (e.modifiers?.ctrl || e.modifiers?.cmd || !target) return openUrl(link.url)
            if (!openTabFromPane(pane.id, { kind: 'pr', ...target })) openPullTab(target)
          }} style={{ display: 'flex', alignItems: 'center', gap: 6, minWidth: 0, cursor: 'pointer' }}>
            <Label color={fg(t, 0.94)} lineHeight={TEXT.lineHeight} weight={600} truncate style={{ flexShrink: 1, minWidth: 0 }}>{title}</Label>
            <Label color={muted(t)} lineHeight={TEXT.lineHeight} style={{ flexShrink: 0 }}>{`#${link.number}`}</Label>
          </div>
          {pr && kind && (
            <div testId="pr-card-facts" style={{ display: 'flex', alignItems: 'center', gap: 10, minWidth: 0, height: 16 }}>
              <Label color={stateColor(t, kind)} size={12} lineHeight={16} weight={500} style={{ flexShrink: 0 }}>{PR_STATE_WORDS[kind]}</Label>
              {pr.state === 'OPEN' && <Checks summary={pr.checks_summary} />}
              {pr.state === 'OPEN' && !pr.is_draft && <Review decision={pr.review_decision} />}
              <DiffStat additions={pr.additions} deletions={pr.deletions} />
              <Branches head={pr.head} base={pr.base} />
            </div>
          )}
          {loading && <Skeleton width={180} height={10} radius={5} still style={{ marginTop: 3, marginBottom: 3 }} />}
        </div>
        <div style={{ display: 'flex', alignItems: 'center', gap: 8, flexShrink: 0 }}>
          {canMerge && <SplitButton testId="pr-card-merge" menuTestId="pr-card-merge-menu" menuLabel="Merge options" size="sm" onClick={() => setConfirming(true)} menu={MERGE_METHODS.map(m => {
            const off = allowed.length > 0 && !allowed.includes(m)
            return <MenuItem key={m} id={m} testId={`pr-card-merge-${m}`} label={METHOD_LABELS[m]} description={off ? 'Turned off for this repository' : undefined} checked={m === method} disabled={off} onSelect={() => pick(m)} />
          })}>{METHOD_LABELS[method]}</SplitButton>}
          <IconButton testId="pr-card-github" label="Open in browser" icon={EXTERNAL} motion="openBrowser" size="sm" onClick={() => openUrl(link.url)} />
        </div>
      </div>
      {entry?.error && !detail && <div style={{ padding: 8, borderTopWidth: 1, borderColor: raisedRim(g, border) }}><ProblemLine testId="pr-card-problem" error={entry.error} action="load this pull request" retry={refresh} projectId={target?.projectId} /></div>}
      {confirming && detail && target && <MergeDialog detail={detail} target={target} method={method} close={() => setConfirming(false)} onMerged={() => { setConfirming(false); refresh() }} />}
    </div>
  )
})

/** "∿∿ ⛙ #42 merged ∿∿" drawn after the turn footer once GitHub reports it merged or closed: where the work this turn opened ended up. */
export const PrStateWave = memo(function PrStateWave({ link }: { link: PullRequestLink }) {
  const t = useTheme()
  const density = useEventDensity()
  const key = keyOf(link)
  const entry = useSyncExternalStore(subscribeCache, () => cache.get(key))
  const detail = entry?.detail
  const pr = detail?.pull_request
  const kind = pr ? resolvePrStateKind(pr, detail?.merge_state_status ?? pr.merge_state_status) : null
  if (!eventShown(density, 'important') || !pr || (kind !== 'merged' && kind !== 'closed')) return null
  const text = `#${pr.number} ${PR_STATE_WORDS[kind].toLowerCase()}`
  const by = kind === 'merged' ? detail?.merged_by : undefined
  const at = kind === 'merged' ? detail?.merged_at : detail?.closed_at
  return (
    <WavyRow testId="pr-state" ariaLabel={`Pull request ${text}`} fresh={false} hint={eventHint(at, by ? `By ${by}` : undefined)}>
      <Icon source={STATE_GLYPHS[kind]} size={12} color={stateColor(t, kind)} />
      <Label color={muted(t)} size={12} lineHeight={16} truncate style={{ flexShrink: 1, minWidth: 0 }}>{text}</Label>
    </WavyRow>
  )
})

const MERGE_METHODS: MergeMethod[] = ['merge', 'squash', 'rebase']

const METHOD_LABELS: Record<MergeMethod, string> = { merge: 'Create merge commit', squash: 'Squash and merge', rebase: 'Rebase and merge' }
const METHOD_WORDS = { squash: 'Squash merge', merge: 'Merge', rebase: 'Rebase and merge' } as const

/** Merging can't be undone, so the card asks first, with the pull request page's words; the merge is at the head it showed. */
function MergeDialog({ detail, target, method, close, onMerged }: { detail: PrDetailResult; target: PrTarget; method?: MergeMethod; close: () => void; onMerged: () => void }) {
  const t = useTheme()
  const [busy, setBusy] = useState(false)
  const [error, setError] = useState<string | null>(null)
  const pr = detail.pull_request
  const merge = async () => {
    setBusy(true); setError(null)
    try {
      await prCall(target.projectId, 'github.pr.action', { project_id: target.projectId, number: target.number, action: 'merge', head_sha: detail.head_sha, body: '', inline_comments: [], ...(method ? { merge_method: method } : {}), ...(target.repo ? { repo: target.repo } : {}) })
      onMerged()
    } catch (e) { setError(problemLine(e, { action: 'merge the pull request' })); setBusy(false) }
  }
  return <Dialog instant={getNav().keyboardNav} testId="pr-card-confirm" onClose={() => { if (!busy) close() }}>
    <DialogHeader title="Merge pull request?" description={`${METHOD_WORDS[method ?? 'squash']} #${pr.number} at the reviewed head into ${pr.base}. The branch stays available.`} onClose={() => { if (!busy) close() }} />
    {error && <div style={{ padding: 16 }}><Label color={t.red}>{error}</Label></div>}
    <div style={{ display: 'flex', justifyContent: 'flex-end', gap: 8, padding: 16 }}>
      <Button size="lg" disabled={busy} onClick={close}>Cancel</Button>
      <Button size="lg" variant="primary" testId="pr-card-confirm-submit" busy={busy} onClick={() => void merge()}>Merge pull request</Button>
    </div>
  </Dialog>
}
