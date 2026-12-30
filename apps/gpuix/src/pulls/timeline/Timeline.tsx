// The Timeline tab: one chronological history of the pull request (comments, reviews with their inline comments, pushes,
// force pushes, review requests and state changes), filtered All / Comments / Reviews / Commits. Replaces the old
// Comments / Reviews / Inline segmented switch. Selecting a comment, a review or an inline comment still feeds Send to agent.
import { problemSentence } from '../../problems/sentence.ts'
import { memo, useCallback, useEffect, useMemo, useRef, useState } from 'react'
import { relativeTime } from '@/lib/format'
import { toggleReviewFinding } from '@/state/prReviewModel'
import type { IssueComment, PrTimelineEvent } from '../../../../../packages/koko-client/src/types.ts'
import { glyph, Icon } from '../../icons.tsx'
import { Button } from '../../kit/Button.tsx'
import { Checkbox } from '../../kit/Checkbox.tsx'
import { PickerChip } from '../../kit/PickerChip.tsx'
import { Segmented } from '../../kit/Segmented.tsx'
import { RADIUS } from '../../kit/controls.ts'
import { FONT_MONO } from '../../theme.ts'
import { alpha, cachedMarkdownTheme as markdownTheme } from '../../transcript/kit.tsx'
import { ink, Label, useTheme } from '../../ui.tsx'
import { column, row } from '../../usage/controls.tsx'
import { PR_SCROLL_LAYOUT } from '../scroll-layout.ts'
import { openUrl, PrLoading, Problem } from '../PrStates.tsx'
import type { Review } from '../useReview.ts'
import { Avatar } from '../../kit/Avatar.tsx'
import { findingFor, filterCounts, reviewFindings, reviewVerb, shortSha, timelineItems, TIMELINE_FILTERS, type Finding, type TimelineFilter, type TimelineItem } from './model.ts'
import { useReadingPosition } from '../useReadingPosition.ts'
import { readView, saveView } from '../viewState.ts'
import { useTimeline } from './useTimeline.ts'
import { timelineSpoken } from './timelineSpoken.ts'
import { CommentBox } from '../comment/CommentBox.tsx'
import { isGitLabMergeRequest } from "../../../../../packages/koko-client/src/pullRequests.ts"
import { commentEvents } from '../issues/model.ts'
import { GithubImages, GithubMarkdown } from '../markdown/GithubMarkdown.tsx'
import { withoutFootnotes } from '../markdown/footnotes.ts'
import { A } from '../../motion/actionGlyphs.ts'

const DOT = {
  opened: glyph('git-pull-request'), comment: glyph('message-01'), commented: glyph('comment-01'), approved: glyph('checkmark-circle-02'), changes: glyph('message-edit-01'),
  commit: glyph('git-commit'), force: glyph('refresh-01'), requested: glyph('user-add-01'), draft: glyph('git-pull-request-draft'), merged: glyph('git-merge'),
  closed: glyph('git-pull-request-closed'), file: glyph('file-01'),
}
const MAX_WIDTH = 780
const COMMITS_SHOWN = 6

/** Comments posted from the box, per pull request, until the timeline's own copy has them: they outlive a tab switch. */
const posted = new Map<string, IssueComment[]>()
function keep(key: string, change: (held: IssueComment[]) => IssueComment[]) {
  const next = change(posted.get(key) ?? [])
  posted.delete(key)
  if (next.length) posted.set(key, next)
  while (posted.size > 16) posted.delete(posted.keys().next().value!)
  return next
}

export function Timeline({ projectId, number, repo, review, onSend, viewKey }: { viewKey?: string; projectId: string; number: number; repo?: string; review: Review; onSend: () => void }) {
  const t = useTheme()
  const [filter, setFilter] = useState<TimelineFilter>(() => { const value = viewKey ? readView(viewKey).filter : 'all'; return TIMELINE_FILTERS.some(f => f.value === value) ? value as TimelineFilter : 'all' })
  const [inline, setInline] = useState(() => viewKey ? readView(viewKey).inline : true)
  const [restorePages] = useState(() => viewKey ? readView(viewKey).timelinePages : 1)
  const { events: loaded, hasMore, loading, error, more, full, page, restoring } = useTimeline(projectId, number, repo, review.revision, review.detail?.head_sha, restorePages)
  useEffect(() => { if (viewKey && page > readView(viewKey).timelinePages) saveView(viewKey, { timelinePages: page }) }, [viewKey, page])
  const scroll = useReadingPosition(viewKey, `timeline:${filter}`, (loaded.length > 0 || !loading) && !restoring)
  // Send to agent checks the pull request out into a chat, which member pull requests can't do yet.
  const pr = review.detail?.pull_request
  const gitlab = isGitLabMergeRequest(pr?.url)
  const bitbucket = pr?.url.startsWith('https://bitbucket.org/')
  const selectable = !repo && !bitbucket && !gitlab
  const requestName = gitlab ? 'merge request' : 'pull request'
  // The pull request's own opening is not a timeline item on GitHub; it leads the history.
  const events = useMemo<PrTimelineEvent[]>(() => pr?.created_at ? [{ id: `opened:${pr.number}`, kind: 'ready_for_review', created_at: pr.created_at, author: pr.author, ...(pr.author_avatar_url ? { avatar_url: pr.author_avatar_url } : {}), ...(pr.author_is_bot ? { author_is_bot: true } : {}) }, ...loaded] : loaded, [pr, loaded])
  // Comments posted from the box follow the history until a refresh brings GitHub's own copy (same id).
  const postedKey = `${projectId}/${repo ?? ''}:${number}`
  const [mine, setMine] = useState(() => ({ key: postedKey, comments: posted.get(postedKey) ?? [] }))
  const own = mine.key === postedKey ? mine.comments : posted.get(postedKey) ?? []
  const change = useCallback((fn: (held: IssueComment[]) => IssueComment[]) => setMine({ key: postedKey, comments: keep(postedKey, fn) }), [postedKey])
  const extra = useMemo(() => { const ids = new Set(loaded.map(e => e.id)); return commentEvents(own.filter(c => !ids.has(c.id))) }, [own, loaded])
  // GitHub's copy is in the history now: the posted one is no longer needed.
  useEffect(() => { if (own.some(c => loaded.some(e => e.id === c.id))) change(held => held.filter(c => !loaded.some(e => e.id === c.id))) }, [own, loaded, change])
  const all = useMemo(() => {
    const history = extra.length ? [...events, ...extra] : events
    return gitlab ? [...history].sort((a, b) => Date.parse(a.created_at) - Date.parse(b.created_at)) : history
  }, [events, extra, gitlab])
  const items = useMemo(() => timelineItems(all, filter), [all, filter])
  const held = filterCounts(loaded, review.detail?.timeline_counts)
  const counts = extra.length ? { ...held, all: held.all + extra.length, comments: held.comments + extra.length } : held
  const target = useMemo(() => ({ projectId, number, ...(pr?.url ? { url: pr.url } : {}), ...(repo ? { repo } : {}) }), [projectId, number, pr?.url, repo])
  const selected = review.draft.selected
  const reviewRef = useRef(review)
  reviewRef.current = review
  const toggle = useCallback((finding: Finding) => {
    const current = reviewRef.current
    current.saveDraft(toggleReviewFinding(current.draft, finding.id, finding.entry))
  }, [])
  const select = useCallback((findings: Finding[]) => {
    const current = reviewRef.current
    let draft = current.draft
    for (const f of findings) if (!draft.selected.includes(f.id)) draft = toggleReviewFinding(draft, f.id, f.entry)
    current.saveDraft(draft)
    onSend()
  }, [onSend])
  const emptyText = filter === 'all' ? `Nothing has happened on this ${requestName} yet.` : `No ${filter} ${hasMore ? 'in what has loaded so far.' : `on this ${requestName}.`}`
  const spoken = timelineSpoken({ filter, loaded: !!pr && !(loading && !loaded.length), failed: !!error && !loaded.length, entries: items.length, more: hasMore || full, emptyText })
  return <GithubImages value={target}><div testId="pr-timeline" style={{ ...column, flexGrow: 1, minHeight: 0, position: 'relative' }}>
    <div testId="pr-timeline-announcer" role="status" aria-live="polite" aria-label={spoken} style={{ position: 'absolute', left: 0, top: 0, width: 1, height: 1, opacity: 0, pointerEvents: 'none' }} />
    <div style={{ ...row, gap: 8, paddingLeft: 24, paddingRight: 24, paddingTop: 16, paddingBottom: 10, flexShrink: 0 }}>
      <Segmented size="sm" aria-label="Timeline filter" value={filter} options={TIMELINE_FILTERS.map(f => ({ value: f.value, label: f.label, ...(review.detail?.timeline_counts || loaded.length ? { count: counts[f.value] } : {}) }))} onChange={v => { setFilter(v as TimelineFilter); if (viewKey) saveView(viewKey, { filter: v }) }} tone="neutral" testId="pr-timeline-filter" />
      <div style={{ flexGrow: 1 }} />
      <PickerChip size="sm" square quiet chevron={false} selected={inline} neutral testId="pr-timeline-inline" onClick={() => { setInline(!inline); if (viewKey) saveView(viewKey, { inline: !inline }) }}>Inline comments</PickerChip>
    </div>
    {error && !loaded.length ? <div style={{ padding: 24 }}><Problem error={error} projectId={projectId} noun="this pull request" refresh={review.refresh} /></div> : <virtual-list ref={scroll} {...PR_SCROLL_LAYOUT} testId="pr-timeline-entries" estimatedItemHeight={96} style={{ flexGrow: 1, minHeight: 0 }}>
      {!pr || (loading && !loaded.length) ? <div key="loading" style={{ padding: 24 }}><PrLoading label="Loading timeline…" rows={5} /></div> : items.length === 0 ? <div key="empty" style={{ padding: 24 }}><Label color={t.textSecondary} size={13}>{emptyText}</Label></div> : items.map((item, i) => <TimelineRow key={item.id} item={item} last={i === items.length - 1 && !hasMore && !full} inline={inline} selectable={selectable} selected={selected} onToggle={toggle} onAddress={selectable ? select : undefined} requestName={requestName} />)}
      {pr && <div key="more" style={{ ...row, gap: 8, paddingLeft: 24, paddingRight: 24, paddingBottom: 24, paddingTop: 4 }}>
        {error && <Label color={t.warning} size={12}>{problemSentence(error, { action: 'load more of the timeline' })}</Label>}
        {hasMore && <Button testId="pr-timeline-more" size="sm" busy={loading} disabled={loading} onClick={more}>{loading ? 'Loading…' : 'Load more'}</Button>}
        {full && <Button size="sm" variant="ghost" onClick={() => openUrl(pr.url)}>Open on {gitlab ? 'GitLab' : bitbucket ? 'Bitbucket' : 'GitHub'} to read the rest</Button>}
      </div>}
      {pr && <CommentBox key="comment" target={target} testId="pr-comment" pullHead={gitlab || bitbucket ? review.detail?.head_sha : undefined}
        onPending={comment => change(held => [...held, comment])}
        onPosted={(id, comment) => {
          if (gitlab || bitbucket) {
            change(held => held.filter(c => c.id !== id))
            review.refresh()
          } else change(held => held.map(c => c.id === id ? comment : c))
        }}
        onFailed={id => change(held => held.filter(c => c.id !== id))} />}
      {pr && <div key="end" style={{ height: 32 }} />}
    </virtual-list>}
    {selectable && selected.length > 0 && <div style={{ ...row, justifyContent: 'center', paddingBottom: 12, paddingTop: 4, flexShrink: 0 }}><Label color={t.text} size={13}>{`${selected.length} selected`}</Label><Button variant="ghost" size="sm" onClick={() => review.updateDraft({ selected: [], findings: {} })}>Clear</Button><Button size="sm" icon={A.sendAgent} motion="sendAgent" onClick={onSend}>Send to agent</Button></div>}
  </div></GithubImages>
}

function dotFor(event: PrTimelineEvent): { icon: string; tone: 'green' | 'red' | 'warning' | 'merged' | 'plain' } {
  switch (event.kind) {
    case 'comment': return { icon: DOT.comment, tone: 'plain' }
    case 'review': {
      const state = (event.state ?? '').toUpperCase()
      return state === 'APPROVED' ? { icon: DOT.approved, tone: 'green' } : state === 'CHANGES_REQUESTED' ? { icon: DOT.changes, tone: 'red' } : { icon: DOT.commented, tone: 'plain' }
    }
    case 'commit': return { icon: DOT.commit, tone: 'plain' }
    case 'force_push': return { icon: DOT.force, tone: 'warning' }
    case 'review_requested': return { icon: DOT.requested, tone: 'plain' }
    case 'ready_for_review': return { icon: DOT.opened, tone: 'green' }
    case 'converted_to_draft': return { icon: DOT.draft, tone: 'plain' }
    case 'merged': return { icon: DOT.merged, tone: 'merged' }
    case 'closed': return { icon: DOT.closed, tone: 'red' }
    case 'reopened': return { icon: DOT.opened, tone: 'green' }
  }
}

/** The line after the author's name. */
function describe(event: PrTimelineEvent, requestName: string): string {
  switch (event.kind) {
    case 'comment': return 'commented'
    case 'review': return reviewVerb(event.state)
    case 'commit': return 'pushed a commit'
    case 'force_push': return 'force-pushed'
    case 'review_requested': return `requested a review${event.target ? ` from ${event.target}` : ''}`
    case 'ready_for_review': return event.id.startsWith('opened:') ? `opened this ${requestName}` : `marked this ${requestName} as ready for review`
    case 'converted_to_draft': return `converted this ${requestName} to a draft`
    case 'merged': return `merged this ${requestName}`
    case 'closed': return `closed this ${requestName}`
    case 'reopened': return `reopened this ${requestName}`
  }
}

export const TimelineRow = memo(function TimelineRow({ item, requestName = 'pull request', last, inline, selectable, selected, onToggle, onAddress }: { item: TimelineItem; requestName?: string; last: boolean; inline: boolean; selectable: boolean; selected: string[]; onToggle: (finding: Finding) => void; onAddress?: (findings: Finding[]) => void }) {
  const t = useTheme()
  const push = item.type === 'push' ? item : null
  const event = item.type === 'event' ? item.event : null
  const dot = push ? { icon: DOT.commit, tone: 'plain' as const } : dotFor(event!)
  const color = dot.tone === 'green' ? t.green : dot.tone === 'red' ? t.red : dot.tone === 'warning' ? t.warning : dot.tone === 'merged' ? t.prMerged : t.iconSecondary
  const author = push ? push.author : event!.author
  const avatar = push ? push.avatar_url : event!.avatar_url
  const when = push ? push.created_at : event!.created_at
  const finding = event ? findingFor(event) : null
  const verb = push ? `pushed ${push.commits.length} ${push.commits.length === 1 ? 'commit' : 'commits'}` : describe(event!, requestName)
  return <div style={{ display: 'flex', justifyContent: 'center', paddingLeft: 24, paddingRight: 24 }}>
    <div testId={`pr-timeline-${item.id}`} style={{ ...row, alignItems: 'flex-start', gap: 12, width: '100%', maxWidth: MAX_WIDTH, position: 'relative', paddingBottom: 18 }}>
      {!last && <div style={{ position: 'absolute', left: 13, top: 30, bottom: 0, width: 1, backgroundColor: t.border }} />}
      <div style={{ display: 'flex', alignItems: 'center', justifyContent: 'center', width: 28, height: 28, borderRadius: 14, flexShrink: 0, backgroundColor: t.v('--background'), borderWidth: 1, borderColor: dot.tone === 'red' ? alpha(t.red, .35) : t.border }}><Icon source={dot.icon} size={14} color={color} /></div>
      <div style={{ ...column, flexGrow: 1, minWidth: 0, flexShrink: 1 }}>
        <div style={{ ...row, gap: 6, minHeight: 28 }}>
          <Avatar login={author} url={avatar} size={16} />
          <Label color={t.text} size={13} lineHeight={18} weight={500}>{author || 'Someone'}</Label>
          <Label color={t.textSecondary} size={13} lineHeight={18} truncate style={{ flexGrow: 1 }}>{verb}</Label>
          {event?.kind === 'force_push' && event.before_sha && <Label color={t.textSecondary} size={12} lineHeight={16} font={FONT_MONO}>{`${shortSha(event.before_sha)} → ${shortSha(event.sha)}`}</Label>}
          <Label color={t.textTertiary} size={12} lineHeight={16}>{relativeTime(when)}</Label>
          {selectable && finding && <Checkbox testId={`pr-select-${item.id}`} aria-label="Select for agent" tone="neutral" checked={selected.includes(finding.id)} onCheckedChange={() => onToggle(finding)} />}
        </div>
        {push && <CommitList commits={push.commits} />}
        {event && finding && <Body text={event.body!} />}
        {event?.kind === 'review' && inline && event.inline_comments?.map((c, i) => <InlineComment key={i} path={c.path} line={c.line} body={c.body} finding={selectable ? findingFor(event, i) : null} selected={selected} onToggle={onToggle} />)}
        {event?.kind === 'review' && inline && (event.inline_count ?? 0) > (event.inline_comments?.length ?? 0) && <Label color={t.textTertiary} size={12} lineHeight={16} style={{ marginTop: 6 }}>{`and ${(event.inline_count ?? 0) - (event.inline_comments?.length ?? 0)} more inline ${(event.inline_count ?? 0) - (event.inline_comments?.length ?? 0) === 1 ? 'comment' : 'comments'} on GitHub`}</Label>}
        {event?.kind === 'review' && (event.state ?? '').toUpperCase() === 'CHANGES_REQUESTED' && onAddress && reviewFindings(event).length > 0 && <div style={{ ...row, gap: 6, marginTop: 8 }}><Button testId="pr-address-feedback" size="sm" icon={A.addressFeedback} motion="addressFeedback" onClick={() => onAddress(reviewFindings(event))}>Address feedback</Button></div>}
      </div>
    </div>
  </div>
})

/** The commits of one push: seven-character sha, then the first line. */
function CommitList({ commits }: { commits: PrTimelineEvent[] }) {
  const t = useTheme()
  const shown = commits.slice(0, COMMITS_SHOWN)
  return <div style={{ ...column, gap: 2, marginTop: 2 }}>
    {shown.map(c => <div key={c.id} style={{ ...row, gap: 8, minHeight: 20 }}>
      <Label color={t.textTertiary} size={12} lineHeight={20} font={FONT_MONO} style={{ flexShrink: 0 }}>{shortSha(c.sha)}</Label>
      <Label color={t.textSecondary} size={13} lineHeight={20} truncate style={{ flexGrow: 1 }}>{c.body ?? ''}</Label>
    </div>)}
    {commits.length > shown.length && <Label color={t.textTertiary} size={12} lineHeight={20}>{`and ${commits.length - shown.length} more`}</Label>}
  </div>
}

/** A comment or review summary in a raised bubble: Markdown, clamped at 16 lines with Show more. The clamped preview omits footnote syntax; expanding renders the full body. */
function Body({ text }: { text: string }) {
  const t = useTheme(); const [clamped, setClamped] = useState(true)
  const lines = text.split('\n'); const tall = lines.length > 16
  const preview = useMemo(() => withoutFootnotes(text).split('\n').slice(0, 16).join('\n'), [text])
  return <div style={{ ...column, gap: 4, marginTop: 6, paddingLeft: 12, paddingRight: 12, paddingTop: 8, paddingBottom: tall ? 6 : 8, borderRadius: RADIUS.lg, backgroundColor: ink(t, .035), borderWidth: 1, borderColor: t.cardEdge }}>
    <GithubMarkdown hardBreaks source={tall && clamped ? preview : text} theme={markdownTheme(t)} onLinkClick={e => e.value && openUrl(e.value)} style={{ userSelect: 'text', color: t.text, fontSize: 14 }} />
    {tall && <Button variant="ghost" size="sm" style={{ alignSelf: 'flex-start' }} onClick={() => setClamped(!clamped)}>{clamped ? 'Show more' : 'Show less'}</Button>}
  </div>
}

/** One inline comment of a review: the file and line it is on, then what was said (always rich Markdown). */
function InlineComment({ path, line, body, finding, selected, onToggle }: { path: string; line?: number; body: string; finding: Finding | null; selected: string[]; onToggle: (finding: Finding) => void }) {
  const t = useTheme()
  return <div style={{ ...column, marginTop: 6, borderRadius: RADIUS.md, borderWidth: 1, borderColor: t.border, overflow: 'hidden' }}>
    <div style={{ ...row, gap: 6, paddingLeft: 10, paddingRight: 8, height: 28, backgroundColor: ink(t, .035), borderBottomWidth: 1, borderColor: t.border }}>
      <Icon source={DOT.file} size={12} color={t.iconSecondary} />
      <Label color={t.textSecondary} size={12} lineHeight={16} font={FONT_MONO} truncate style={{ flexGrow: 1 }}>{path}</Label>
      {line ? <Label color={t.textTertiary} size={12} lineHeight={16}>{`line ${line}`}</Label> : <Label color={t.textTertiary} size={12} lineHeight={16}>outdated</Label>}
      {finding && <Checkbox testId="pr-select-inline" aria-label="Select inline comment for agent" tone="neutral" checked={selected.includes(finding.id)} onCheckedChange={() => onToggle(finding)} />}
    </div>
    <div style={{ paddingLeft: 10, paddingRight: 10, paddingTop: 6, paddingBottom: 6 }}>
      <GithubMarkdown hardBreaks source={body} theme={markdownTheme(t)} onLinkClick={e => e.value && openUrl(e.value)} style={{ userSelect: 'text', color: t.text, fontSize: 13 }} />
    </div>
  </div>
}
