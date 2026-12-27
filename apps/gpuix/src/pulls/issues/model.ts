// Pure logic of the Issues tab (#217): the state words, the filters, the comment timeline and the first message of a thread
// started from an issue. No React and no theme, so it is unit-tested directly (`model.test.ts`).
import type { Issue, IssueComment, IssueDetailResult, PrTimelineEvent } from '../../../../../packages/koko-client/src/types.ts'
import { untrustedDataBlock } from '../../../../../packages/koko-client/src/untrustedPrompt.ts'

/** Issues per read: a page of the daemon's list. */
export const PAGE = 30

export type IssueFilterState = 'open' | 'closed'
export const STATES = [['open', 'Open'], ['closed', 'Closed']] as const

export interface IssueStateWord { label: 'Open' | 'Closed' | 'Not planned'; tone: 'open' | 'done' | 'muted' }

/** How an issue's state reads: GitHub says "Not planned" for an issue closed as such. */
export function stateWord(issue: Pick<Issue, 'state' | 'state_reason'>): IssueStateWord {
  if (issue.state !== 'CLOSED') return { label: 'Open', tone: 'open' }
  return issue.state_reason === 'NOT_PLANNED' ? { label: 'Not planned', tone: 'muted' } : { label: 'Closed', tone: 'done' }
}

/** The label names after choosing or clearing `name`. */
export function toggleLabel(labels: readonly string[], name: string): string[] {
  return labels.includes(name) ? labels.filter(l => l !== name) : [...labels, name]
}

/** The logins the Assignee menu offers: the signed-in account first, then everyone assigned in the loaded issues. */
export function assigneeChoices(issues: readonly Issue[], chosen?: string): string[] {
  const logins = new Set<string>()
  for (const issue of issues) for (const a of issue.assignees ?? []) logins.add(a.login)
  if (chosen && chosen !== '@me') logins.add(chosen)
  return [...logins].sort((a, b) => a.localeCompare(b))
}

/** Merge a further page into what is held; an issue already held (by number) keeps its place. */
export function appendIssues(held: readonly Issue[], page: readonly Issue[]): Issue[] {
  const numbers = new Set(held.map(i => i.number))
  return [...held, ...page.filter(i => !numbers.has(i.number))]
}

/** An issue's comments as the pull request timeline's events, so its rows draw them. */
export function commentEvents(comments: readonly IssueComment[]): PrTimelineEvent[] {
  return comments.map(c => ({
    id: c.id, kind: 'comment', created_at: c.created_at, author: c.author, body: c.body, url: c.url,
    ...(c.author_avatar_url ? { avatar_url: c.author_avatar_url } : {}),
    ...(c.author_is_bot ? { author_is_bot: true } : {}),
  }))
}

/** A thread's first message reads at most this many fetched comments. */
export const PROMPT_COMMENTS = 20
/** A thread's first message is at most this many bytes. */
export const PROMPT_LIMIT = 24_000

const cut = (text: string, limit: number) => text.length <= limit ? text : `${text.slice(0, limit).trimEnd()}…`
const clean = (text: string) => text.replace(/<!--[\s\S]*?-->/g, '').replace(/\n{3,}/g, '\n\n').trim()

/**
 * The first message of a thread started from an issue. Trusted instructions
 * name only the issue reference and its state; the title, labels, milestone,
 * author, description and comments are framed as untrusted data, fitted to
 * `PROMPT_LIMIT` with every fetched comment present (short ones whole, long
 * ones sharing the budget, each cut marked). Comments beyond the fetched
 * page stay a count. `repoName` names the repository of a group project.
 */
export function issuePrompt(detail: IssueDetailResult, repoName?: string): string {
  const { issue } = detail
  const shown = detail.comments.slice(0, PROMPT_COMMENTS)
  const unread = Math.max(0, detail.comment_count - shown.length)
  const head = `Work on Issue #${issue.number} on GitHub${repoName ? ` in ${repoName}` : ''} (${issue.url}). State: ${stateWord(issue).label.toLowerCase()}.`
  const tail = 'Start by reading the code this issue is about, then tell me what you plan to change. Do not push or close the issue without asking.'
  const unreadLine = unread > 0 ? `${unread} more ${unread === 1 ? 'comment is' : 'comments are'} on GitHub: ${issue.url}` : ''
  const body = clean(detail.body)
  const details = [issue.labels?.length ? `Labels: ${issue.labels.map(l => l.name).join(', ')}` : '', issue.milestone ? `Milestone: ${issue.milestone}` : '', `Opened by ${issue.author || 'someone'}`].filter(Boolean).join('. ')
  const records = [
    { heading: 'Issue title', text: issue.title },
    { heading: 'Issue details', text: details },
    ...(body ? [{ heading: 'Issue description', text: body }] : []),
    ...shown.flatMap(c => {
      const text = clean(c.body)
      return text ? [{ heading: `Comment by ${c.author || 'Someone'} (${c.created_at.slice(0, 10)})`, text }] : []
    }),
  ]
  const trusted = [head, ...(body ? [] : ['The issue has no description.']), ...(unreadLine ? [unreadLine] : []), tail]
  const budget = PROMPT_LIMIT - new TextEncoder().encode(trusted.join('\n\n')).byteLength - 2 * trusted.length
  const block = untrustedDataBlock('Issue content from GitHub:', records, budget)
  return [head, ...(body ? [] : ['The issue has no description.']), block, ...(unreadLine ? [unreadLine] : []), tail].join('\n\n')
}

/** The thread's title: the issue's number and title, bounded. */
export function threadTitle(issue: Pick<Issue, 'number' | 'title'>): string {
  return cut(`#${issue.number} ${issue.title}`, 80)
}

/**
 * What a screen reader hears as the Issues list narrows (#37). Browsing
 * (no search, label or assignee filter) stays silent, and a failure stays
 * silent here because the problem state carries an alert. While a fresh
 * search or filter is still loading, "Searching issues." stands in so a
 * previous count never speaks for the new filter. A settled count names
 * only the loaded issues, with more available while older pages remain.
 */
export function issuesSpoken(input: {
  /** A search, label or assignee filter is narrowing the list. */
  narrowed: boolean
  /** The fresh result for the current filter has not landed yet. */
  searching: boolean
  failed: boolean
  count: number
  hasMore: boolean
  /** The list holds its cap, so no further page can be shown. */
  capped: boolean
  /** The visible empty title, shared so spoken and visible cannot drift. */
  emptyTitle: string
}): string {
  if (!input.narrowed || input.failed) return ''
  if (input.searching) return 'Searching issues.'
  if (input.count === 0) return input.emptyTitle
  const noun = input.count === 1 ? 'issue' : 'issues'
  if (input.capped) return `Showing the newest ${input.count} ${noun}.`
  return input.hasMore ? `Showing ${input.count} ${noun}. More available.` : `${input.count} ${noun}.`
}
