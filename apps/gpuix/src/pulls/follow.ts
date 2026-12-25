// Followed pull requests (#210, desktop slice): the list persists in the
// shell's per-environment store, and while the window is visible each followed
// pull request is re-read every minute (backing off to fifteen on failures,
// at most three at a time). A change worth hearing about gets one toast and,
// while the window is not focused, one system notification, under the same
// `notifications` setting as agent toasts. Following ends on merge, close, or
// unfollow. A hidden window reads nothing and catches up when shown, like the
// Actions watcher. Pull requests opened from a thread are followed on their
// own, unless that is turned off in Settings, Notifications. That page also
// holds the per-event notice toggles and quiet hours: during quiet hours the
// checks themselves wait, so the first read after the window diffs against
// the last one before it and announces the night's changes once, together.
import { useSyncExternalStore } from 'react'
import type { PrDetailResult } from '../../../../packages/koko-client/src/types.ts'
import { mapWithConcurrency } from '@/lib/workload'
import { getData } from '../composer/store.ts'
import { notifications } from '../native/notifications.ts'
import { isWindowVisible, onWindowVisibility } from '../native/visibility.ts'
import { goPage } from '../nav/history.ts'
import { toast } from '../shell/toasts.tsx'
import { isWindowFocused } from '../shell/window.ts'
import { focusPull } from './actions/store.ts'
import { prCall } from './client.ts'
import { getState, machineOfProjectId, subscribe } from '../state.ts'
import { filterFollowEvents, followDelayMs, followEnded, followEvents, followKey, githubRateLimitPauseMs, isFollowRefusal, mergeUnknown, quietEndsAt, withKnownMergeState, readAutoFollow, readFollowEventPrefs, readFollows, readQuietHours, signatureOf, withAutoFollow, type FollowEventKind, type FollowEventPrefs, type FollowRecord, type FollowTarget, type QuietHours } from './followModel.ts'
import { load, save } from './persist.ts'

const KEY = 'pulls.following'
const AUTO_KEY = 'pulls.autoFollow'
const EVENTS_KEY = 'pulls.followEvents'
const QUIET_KEY = 'pulls.quietHours'
let follows: FollowRecord[] | null = null
let autoFollow: boolean | null = null
let eventPrefs: FollowEventPrefs | null = null
let quietHours: QuietHours | null = null
const listeners = new Set<() => void>()
const failures = new Map<string, number>()
const dueAt = new Map<string, number>()
const unreachable = new Set<string>()
/**
 * Machines whose GitHub read channel was explicitly refused (tool missing,
 * signed out, or no access), by connection epoch. Polling them again cannot
 * change the answer, so their follows wait until the connection reopens or
 * the user follows by hand. A refusal that lands after a reconnect belongs
 * to the old connection and is dropped.
 */
const refused = new Map<string, number>()
let connectionEpoch = 0
let connectionOpen = false
const machineKey = (record: FollowRecord) => record.machine ?? ''
const isRefused = (record: FollowRecord) => refused.get(machineKey(record)) === connectionEpoch
/** Head last given a short mergeability recheck, so an unknown state rechecks once, not every few seconds. */
const unknownRechecked = new Map<string, string>()
const targets = new Map<string, FollowTarget>()
let timer: ReturnType<typeof setTimeout> | null = null
/** Background reads pause until this time while a GitHub rate limit holds. */
let rateLimitedUntil = 0
let polling = false
let started = false

function read(): FollowRecord[] {
  follows ??= readFollows(load(KEY, []))
  return follows
}
function write(next: FollowRecord[]) {
  follows = next
  save(KEY, next.length ? next : undefined)
  for (const listener of [...listeners]) listener()
}

export const isFollowing = (target: FollowTarget) => read().some(record => followKey(record) === followKey(target))

/** Re-render when the followed set changes (the row mark and the detail menu). */
export function useFollowing(target: FollowTarget): boolean {
  return useSyncExternalStore(
    listener => { listeners.add(listener); return () => { listeners.delete(listener) } },
    () => isFollowing(target),
  )
}

/** Follow with the detail already on screen as the baseline, so nothing old announces. */
export function followPull(target: FollowTarget, detail: PrDetailResult) {
  const record: FollowRecord = {
    ...target,
    title: detail.pull_request.title,
    url: detail.pull_request.url,
    signature: signatureOf(detail),
  }
  refused.delete(target.machine ?? '')
  write([...read().filter(known => followKey(known) !== followKey(target)), record].slice(-50))
  startFollowWatch()
  schedule()
}

/** Whether pull requests opened from a thread are followed on their own. On by default. */
export function useAutoFollow(): boolean {
  return useSyncExternalStore(
    listener => { listeners.add(listener); return () => { listeners.delete(listener) } },
    () => (autoFollow ??= readAutoFollow(load(AUTO_KEY, undefined))),
  )
}

export function setAutoFollow(enabled: boolean) {
  autoFollow = enabled
  save(AUTO_KEY, enabled ? undefined : false)
  for (const listener of [...listeners]) listener()
}

const readEventPrefs = () => (eventPrefs ??= readFollowEventPrefs(load(EVENTS_KEY, undefined)))
const readQuiet = () => (quietHours ??= readQuietHours(load(QUIET_KEY, undefined)))

/** Which followed changes announce, from Settings, Notifications. All on by default. */
export function useFollowEventPrefs(): FollowEventPrefs {
  return useSyncExternalStore(
    listener => { listeners.add(listener); return () => { listeners.delete(listener) } },
    readEventPrefs,
  )
}

export function setFollowEvent(kind: FollowEventKind, enabled: boolean) {
  eventPrefs = { ...readEventPrefs(), [kind]: enabled }
  save(EVENTS_KEY, Object.values(eventPrefs).every(Boolean) ? undefined : eventPrefs)
  for (const listener of [...listeners]) listener()
}

/** Quiet hours for followed notices. Off by default, local whole hours. */
export function useQuietHours(): QuietHours {
  return useSyncExternalStore(
    listener => { listeners.add(listener); return () => { listeners.delete(listener) } },
    readQuiet,
  )
}

export function setQuietHours(next: QuietHours) {
  quietHours = next
  save(QUIET_KEY, next)
  for (const listener of [...listeners]) listener()
  // A changed window takes effect now: nothing stays parked until the old end.
  dueAt.clear()
  schedule()
}

/**
 * Follow a pull request just opened from a thread, unless auto-follow is off.
 * No signature yet: the first read, due at once, is the baseline, so the
 * opening itself announces nothing and later changes announce once each.
 */
export function autoFollowPull(projectId: string, pull: { number: number; title: string; url: string; state?: string }, repo?: string) {
  if (!(autoFollow ??= readAutoFollow(load(AUTO_KEY, undefined)))) return
  if (!Number.isInteger(pull.number) || pull.number <= 0 || (pull.state && pull.state.toUpperCase() !== 'OPEN')) return
  const machine = machineOfProjectId(projectId)
  const record: FollowRecord = {
    projectId, number: pull.number, ...(repo ? { repo } : {}), ...(machine ? { machine } : {}),
    title: pull.title, url: pull.url, signature: null,
  }
  const next = withAutoFollow(read(), record)
  if (next === read()) return
  write(next)
  startFollowWatch()
  schedule()
}

export function unfollowPull(target: FollowTarget) {
  failures.delete(followKey(target))
  unreachable.delete(followKey(target))
  unknownRechecked.delete(followKey(target))
  dueAt.delete(followKey(target))
  write(read().filter(record => followKey(record) !== followKey(target)))
  schedule()
}

/** Called by the app shell with the other live feeds; safe to call again. */
export function startFollowWatch() {
  if (started) return
  started = true
  connectionOpen = getState().status === 'open'
  subscribe(() => {
    const open = getState().status === 'open'
    if (open && !connectionOpen) {
      connectionEpoch += 1
      refused.clear()
      schedule()
    }
    connectionOpen = open
  })
  onWindowVisibility(visible => { if (visible) void poll(); else stop() })
  notifications.onClick(id => {
    const target = targets.get(id)
    if (target) openFollowed(target)
  })
  schedule()
}

function openFollowed(target: FollowTarget) {
  goPage('pulls')
  focusPull(target)
}
function stop() { if (timer) clearTimeout(timer); timer = null }
function schedule() {
  stop()
  const active = read().filter(record => !isRefused(record))
  if (!started || !isWindowVisible() || !active.length) return
  const next = Math.min(...active.map(record => dueAt.get(followKey(record)) ?? 0))
  timer = setTimeout(() => { timer = null; void poll() }, Math.max(0, Math.max(next, rateLimitedUntil) - Date.now()))
}

async function poll() {
  if (polling || !isWindowVisible() || !read().length || Date.now() < rateLimitedUntil) { schedule(); return }
  // Before the daemon connects there is nothing to read; the next schedule
  // after connection (a minute on) picks the follows up.
  if (getState().status !== 'open') {
    for (const record of read()) dueAt.set(followKey(record), Date.now() + followDelayMs(0))
    schedule()
    return
  }
  const quietEnd = quietEndsAt(readQuiet(), new Date())
  if (quietEnd !== null) {
    for (const record of read()) dueAt.set(followKey(record), quietEnd)
    schedule()
    return
  }
  const due = read().filter(record => !isRefused(record) && (dueAt.get(followKey(record)) ?? 0) <= Date.now())
  if (!due.length) { schedule(); return }
  polling = true
  try {
    await mapWithConcurrency(due, 3, check)
  } finally {
    polling = false
    schedule()
  }
}

async function check(record: FollowRecord) {
  const key = followKey(record)
  const epoch = connectionEpoch
  let detail: PrDetailResult
  try {
    // Background: the daemon keeps this read out of the last slice of
    // GitHub API quota, so a manual read still works near the limit.
    detail = await prCall(record.projectId, 'github.pr.detail', {
      project_id: record.projectId, number: record.number, background: true, ...(record.repo ? { repo: record.repo } : {}),
    }, record.machine)
  } catch (error) {
    const pause = githubRateLimitPauseMs(error)
    if (pause !== null) {
      // One limit pauses every follow until it resets; it is not an
      // unreachable repository, so nothing announces.
      rateLimitedUntil = Math.max(rateLimitedUntil, Date.now() + pause)
      dueAt.set(key, rateLimitedUntil)
      return
    }
    if (isFollowRefusal(error)) {
      // Explicit refusal: stop polling this machine until the connection
      // reopens, and say so once. A late refusal from the connection before
      // a reconnect must not silence the new one.
      if (epoch === connectionEpoch && !isRefused(record)) {
        refused.set(machineKey(record), epoch)
        failures.delete(key)
        announce(record, 'error', `Can't check #${record.number}`, 'GitHub refused the read. Koko stops checking until it reconnects.')
      }
      return
    }
    const count = (failures.get(key) ?? 0) + 1
    failures.set(key, count)
    dueAt.set(key, Date.now() + followDelayMs(count))
    // One plain report per unreachable stretch, not one per retry.
    if (count >= 2 && !unreachable.has(key)) {
      unreachable.add(key)
      announce(record, 'error', `Can't check #${record.number}`, 'Its repository is unreachable. Koko keeps trying.')
    }
    return
  }
  failures.delete(key)
  unreachable.delete(key)
  // Unfollowed while the read was in flight: the answer is no longer wanted.
  if (!isFollowing(record)) return
  const raw = signatureOf(detail)
  const signature = withKnownMergeState(record.signature, raw)
  // Mergeability still calculating: recheck once shortly for this head,
  // then back to the normal minute so a stuck unknown cannot spend quota.
  if (mergeUnknown(raw) && unknownRechecked.get(key) !== raw.head) {
    unknownRechecked.set(key, raw.head)
    dueAt.set(key, Date.now() + 15_000)
  } else {
    if (!mergeUnknown(raw)) unknownRechecked.delete(key)
    dueAt.set(key, Date.now() + followDelayMs(0))
  }
  const events = filterFollowEvents(followEvents(record.signature, signature), readEventPrefs())
  const next = { ...record, title: detail.pull_request.title, url: detail.pull_request.url, signature }
  write(followEnded(signature)
    ? read().filter(known => followKey(known) !== key)
    : read().map(known => followKey(known) === key ? next : known))
  if (events.length) {
    const kind = events.some(event => event.kind === 'checks' || event.kind === 'conflict' || event.text === 'Changes requested') ? 'error'
      : events.some(event => event.kind === 'merged' || event.kind === 'ready' || event.text === 'Approved') ? 'success' : 'default'
    announce(next, kind, `#${record.number} ${next.title}`, events.map(event => event.text).join(' · '))
  }
}

function announce(record: FollowRecord, kind: 'default' | 'success' | 'error', title: string, body: string) {
  if (getData().settings?.notifications === false) return
  const id = `pull-follow:${followKey(record)}:${record.signature?.head ?? ''}:${body}`
  targets.set(id, record)
  if (targets.size > 100) targets.delete(targets.keys().next().value!)
  const show = kind === 'error' ? toast.error : kind === 'success' ? toast.success : toast
  show(title, { id, description: body, duration: 8000, action: { label: 'Open pull request', onClick: () => openFollowed(record) } })
  if (isWindowFocused()) return
  void notifications.requestPermission().then(status => {
    if (status === 'granted' && !isWindowFocused()) {
      return notifications.post({ id, title, body, group: `pull-follow:${followKey(record)}` })
    }
  }).catch(error => console.error('[notifications]', error))
}
