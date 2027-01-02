// Following a pull request (#210, desktop slice): the pure half. A signature is
// the part of a detail read worth announcing about; diffing two signatures
// gives the changes to notify on, once each. Draft check updates stay quiet,
// and CI progress with the same failures says nothing again.
import { errorMessage, problemOf } from '../../../../packages/koko-client/src/problem.ts'
import { checkBucket } from '../../../../packages/koko-client/src/pullRequests.ts'
import type { PrDetailResult } from '../../../../packages/koko-client/src/types.ts'

export interface FollowTarget { projectId: string; number: number; repo?: string; machine?: string }
export interface FollowSignature {
  state: string
  draft: boolean
  head: string
  /** Names of the checks currently failing, sorted. */
  failing: string[]
  review: string
  comments: number | null
  conflict: boolean
  mergeState: string
  /** The host is still calculating mergeability, so conflict and readiness are not known yet. */
  mergeUnknown?: boolean
}
export interface FollowRecord extends FollowTarget {
  title: string
  url: string
  signature: FollowSignature | null
}
export type FollowEventKind = 'merged' | 'closed' | 'checks' | 'verdict' | 'comments' | 'conflict' | 'ready'
export interface FollowEvent { kind: FollowEventKind; text: string }

export const followKey = (target: FollowTarget) => `${target.machine ? `${target.machine}:` : ''}${target.projectId}${target.repo ? `/${target.repo}` : ''}:${target.number}`

export function signatureOf(detail: PrDetailResult): FollowSignature {
  const pr = detail.pull_request
  const mergeState = (detail.merge_state_status ?? pr.merge_state_status ?? '').toUpperCase()
  return {
    state: pr.state.toUpperCase(),
    draft: pr.is_draft,
    head: detail.head_sha,
    failing: detail.checks.filter(check => checkBucket(check) === 'failed').map(check => check.name).sort(),
    review: (pr.review_decision ?? '').toUpperCase(),
    comments: detail.comment_count ?? null,
    conflict: pr.mergeable === 'CONFLICTING' || mergeState === 'DIRTY',
    mergeState,
    mergeUnknown: pr.state.toUpperCase() === 'OPEN' &&
      (mergeState === 'UNKNOWN' || ((pr.mergeable ?? '').toUpperCase() === 'UNKNOWN' && !mergeState)),
  }
}

const READY_STATES = ['CLEAN', 'HAS_HOOKS']

/** Changes worth one notice. No previous signature is the baseline: it announces nothing. */
export function followEvents(previous: FollowSignature | null, next: FollowSignature): FollowEvent[] {
  if (!previous) return []
  if (next.state === 'MERGED' && previous.state !== 'MERGED') return [{ kind: 'merged', text: 'Merged' }]
  if (next.state === 'CLOSED' && previous.state !== 'CLOSED') return [{ kind: 'closed', text: 'Closed' }]
  if (next.state !== 'OPEN') return []
  const events: FollowEvent[] = []
  if (!next.draft) {
    // Failures stay quiet while a draft, so leaving draft surfaces the ones already failing.
    const fresh = next.failing.filter(name => previous.draft || !previous.failing.includes(name))
    if (fresh.length) events.push({ kind: 'checks', text: fresh.length === 1 ? `Check failed: ${fresh[0]}` : `${fresh.length} checks failed` })
  }
  if (next.review !== previous.review && next.review === 'APPROVED') events.push({ kind: 'verdict', text: 'Approved' })
  if (next.review !== previous.review && next.review === 'CHANGES_REQUESTED') events.push({ kind: 'verdict', text: 'Changes requested' })
  if (previous.comments !== null && next.comments !== null && next.comments > previous.comments) {
    const count = next.comments - previous.comments
    events.push({ kind: 'comments', text: count === 1 ? '1 new comment' : `${count} new comments` })
  }
  if (!mergeUnknown(next) && next.conflict && !previous.conflict) events.push({ kind: 'conflict', text: 'Now has conflicts' })
  if (!mergeUnknown(next) && !next.draft && !next.conflict && READY_STATES.includes(next.mergeState) && (previous.draft || !READY_STATES.includes(previous.mergeState))) {
    events.push({ kind: 'ready', text: 'Ready to merge' })
  }
  return events
}

/** A followed pull request stops being followed once it merges or closes. */
export const followEnded = (signature: FollowSignature) => signature.state === 'MERGED' || signature.state === 'CLOSED'

export const mergeUnknown = (signature: FollowSignature) =>
  signature.mergeUnknown === true || signature.mergeState === 'UNKNOWN'

/**
 * An unknown mergeability read carries the last known conflict and merge
 * state, so it cannot hide a conflict or make the next known read announce
 * the same conflict again. The unknown mark stays for the short recheck.
 */
export function withKnownMergeState(previous: FollowSignature | null, next: FollowSignature): FollowSignature {
  if (!previous || !mergeUnknown(next)) return next
  return { ...next, conflict: previous.conflict, mergeState: previous.mergeState, mergeUnknown: true }
}

const isRecord = (value: unknown): value is Record<string, unknown> => !!value && typeof value === 'object' && !Array.isArray(value)
const isSignature = (value: unknown): value is FollowSignature =>
  isRecord(value) && typeof value.state === 'string' && typeof value.draft === 'boolean' && typeof value.head === 'string' &&
  Array.isArray(value.failing) && value.failing.every(name => typeof name === 'string') &&
  typeof value.review === 'string' && (value.comments === null || typeof value.comments === 'number') &&
  typeof value.conflict === 'boolean' && typeof value.mergeState === 'string' &&
  (value.mergeUnknown === undefined || typeof value.mergeUnknown === 'boolean')

/** The persisted follows, dropping anything malformed and capping the list. */
export function readFollows(value: unknown, cap = 50): FollowRecord[] {
  if (!Array.isArray(value)) return []
  const seen = new Set<string>()
  const out: FollowRecord[] = []
  for (const entry of value) {
    if (!isRecord(entry) || typeof entry.projectId !== 'string' || !entry.projectId ||
      typeof entry.number !== 'number' || !Number.isInteger(entry.number) || entry.number <= 0 ||
      (entry.repo !== undefined && typeof entry.repo !== 'string') ||
      (entry.machine !== undefined && typeof entry.machine !== 'string')) continue
    const record: FollowRecord = {
      projectId: entry.projectId,
      number: entry.number,
      ...(entry.repo ? { repo: entry.repo } : {}),
      ...(entry.machine ? { machine: entry.machine } : {}),
      title: typeof entry.title === 'string' ? entry.title : '',
      url: typeof entry.url === 'string' ? entry.url : '',
      signature: isSignature(entry.signature) ? entry.signature : null,
    }
    const key = followKey(record)
    if (seen.has(key)) continue
    seen.add(key)
    out.push(record)
    if (out.length >= cap) break
  }
  return out
}

/** Auto-follow for pull requests opened from a thread is on unless turned off. */
export const readAutoFollow = (value: unknown) => value !== false

/**
 * Add a just-opened pull request to the follows, with no signature yet: the
 * first read is its baseline and announces nothing. One already followed
 * keeps its record and baseline, so the same list comes back.
 */
export function withAutoFollow(records: FollowRecord[], record: FollowRecord, cap = 50): FollowRecord[] {
  if (records.some(known => followKey(known) === followKey(record))) return records
  return [...records, record].slice(-cap)
}

/** Poll delay after `failures` consecutive failures: 60s, doubling to a 15 minute cap. */
export const followDelayMs = (failures: number) => Math.min(60_000 * 2 ** Math.max(0, failures), 15 * 60_000)

export const FOLLOW_EVENT_KINDS: FollowEventKind[] = ['checks', 'verdict', 'comments', 'conflict', 'ready', 'merged', 'closed']

/** Which followed changes announce. Every kind is on unless turned off. */
export type FollowEventPrefs = Record<FollowEventKind, boolean>

export function readFollowEventPrefs(value: unknown): FollowEventPrefs {
  const stored = isRecord(value) ? value : {}
  return Object.fromEntries(FOLLOW_EVENT_KINDS.map(kind => [kind, stored[kind] !== false])) as FollowEventPrefs
}

export const filterFollowEvents = (events: FollowEvent[], prefs: FollowEventPrefs) =>
  events.filter(event => prefs[event.kind])

/** Quiet hours for followed notices, in local whole hours. Off by default. */
export interface QuietHours { enabled: boolean; start: number; end: number }

const hourOf = (value: unknown, fallback: number) =>
  typeof value === 'number' && Number.isInteger(value) && value >= 0 && value <= 23 ? value : fallback

export function readQuietHours(value: unknown): QuietHours {
  const stored = isRecord(value) ? value : {}
  return { enabled: stored.enabled === true, start: hourOf(stored.start, 22), end: hourOf(stored.end, 7) }
}

/** A window may run past midnight. Equal start and end is no window, never a full day. */
export function inQuietHours(prefs: QuietHours, at: Date): boolean {
  if (!prefs.enabled || prefs.start === prefs.end) return false
  const hour = at.getHours()
  return prefs.start < prefs.end
    ? hour >= prefs.start && hour < prefs.end
    : hour >= prefs.start || hour < prefs.end
}

/** When the current quiet window ends, or null outside one. Checks wait until then. */
export function quietEndsAt(prefs: QuietHours, at: Date): number | null {
  if (!inQuietHours(prefs, at)) return null
  const end = new Date(at)
  end.setHours(prefs.end, 0, 0, 0)
  if (end.getTime() <= at.getTime()) end.setDate(end.getDate() + 1)
  return end.getTime()
}

/**
 * How long background GitHub polling pauses for a rate-limit failure, or
 * `null` when the failure is not one. The daemon names the reset or wait in
 * the retry action's params; older daemons leave only the text, read the
 * same way. No time named: the 15 minute cap, then the next read re-pauses
 * if the limit still holds. Polling into an active limit only spends the
 * budget the user's own agents share.
 */
export function githubRateLimitPauseMs(error: unknown, now = Date.now()): number | null {
  const problem = problemOf(error)
  const text = problem?.detail ?? errorMessage(error)
  const named = problem?.subject === 'gh_rate_limit'
  if (!named && !/api rate limit|rate limit (?:exceeded|reached)|secondary rate limit|rate[- ]limited|HTTP 429|too many requests/i.test(text)) return null
  const params = problem?.action?.id === 'retry' && problem.action.params && typeof problem.action.params === 'object'
    ? problem.action.params as Record<string, unknown> : {}
  const clamp = (ms: number) => Math.min(Math.max(ms, 60_000), 2 * 60 * 60_000)
  if (typeof params.retry_at_ms === 'number') return clamp(params.retry_at_ms - now)
  if (typeof params.retry_after_seconds === 'number' && params.retry_after_seconds > 0) return clamp(params.retry_after_seconds * 1000)
  const reset = /(?:reset at|resets at)\s+(\S+)/i.exec(text)?.[1]
  const resetAt = reset ? Date.parse(reset.replace(/[).,;]+$/, '')) : Number.NaN
  if (!Number.isNaN(resetAt)) return clamp(resetAt - now)
  const wait = /(?:retry after|try again in|wait)\s+(\d+)\s*(seconds?|secs?|minutes?|mins?|hours?|hrs?)\b/i.exec(text)
  if (wait) {
    const unit = wait[2].toLowerCase()
    const scale = unit.startsWith('h') ? 3600_000 : unit.startsWith('m') ? 60_000 : 1000
    return clamp(Number(wait[1]) * scale)
  }
  return followDelayMs(9)
}

/**
 * An explicit refusal of the GitHub read channel: the daemon says the tool
 * is missing, signed out, or not allowed in this repository. Polling again
 * cannot change that, so the caller caches it per machine and stops until
 * the connection reopens. Rate limits keep their own pause, and transport,
 * offline, policy, and not-found failures are never cached: they can clear
 * on their own, and a private repository the account cannot see must not
 * silence follows the account can see.
 */
export function isFollowRefusal(error: unknown): boolean {
  return followRefusalNotice(error, false) !== null
}

/**
 * The one notice for a refusal, or `null` when the failure is not one. The
 * stop covers every follow on the machine, so the title says that instead
 * of naming the pull request that happened to be checked first. The body
 * names the cause and the one fix; following by hand clears the cache, so
 * that is the resume step each fix ends with.
 */
export function followRefusalNotice(error: unknown, remote: boolean): { title: string; body: string } | null {
  const problem = problemOf(error)
  if (problem?.subject !== 'gh') return null
  const resume = 'then follow a pull request by hand to resume checks.'
  const body = problem.kind === 'tool_missing'
    ? `The GitHub CLI is not installed. Install it, ${resume}`
    : problem.kind === 'signed_out'
      ? `The GitHub CLI is signed out. Run gh auth login, ${resume}`
      : problem.kind === 'permission'
        ? `The GitHub account has no access to this repository. Grant access, ${resume}`
        : null
  if (body === null) return null
  return { title: `Follows stopped on ${remote ? 'that' : 'this'} machine`, body }
}
