// Followed pull requests (#210, desktop slice): the list persists in the
// shell's per-environment store, and while the window is visible each followed
// pull request is re-read every minute (backing off to fifteen on failures,
// at most three at a time). A change worth hearing about gets one toast and,
// while the window is not focused, one system notification, under the same
// `notifications` setting as agent toasts. Following ends on merge, close, or
// unfollow. A hidden window reads nothing and catches up when shown, like the
// Actions watcher. Pull requests opened from a thread are followed on their
// own, unless that is turned off in Settings, Notifications.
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
import { getState, machineOfProjectId } from '../state.ts'
import { followDelayMs, followEnded, followEvents, followKey, githubRateLimitPauseMs, readAutoFollow, readFollows, signatureOf, withAutoFollow, type FollowRecord, type FollowTarget } from './followModel.ts'
import { load, save } from './persist.ts'

const KEY = 'pulls.following'
const AUTO_KEY = 'pulls.autoFollow'
let follows: FollowRecord[] | null = null
let autoFollow: boolean | null = null
const listeners = new Set<() => void>()
const failures = new Map<string, number>()
const dueAt = new Map<string, number>()
const unreachable = new Set<string>()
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
  dueAt.delete(followKey(target))
  write(read().filter(record => followKey(record) !== followKey(target)))
  schedule()
}

/** Called by the app shell with the other live feeds; safe to call again. */
export function startFollowWatch() {
  if (started) return
  started = true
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
  if (!started || !isWindowVisible() || !read().length) return
  const next = Math.min(...read().map(record => dueAt.get(followKey(record)) ?? 0))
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
  const due = read().filter(record => (dueAt.get(followKey(record)) ?? 0) <= Date.now())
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
  let detail: PrDetailResult
  try {
    detail = await prCall(record.projectId, 'github.pr.detail', {
      project_id: record.projectId, number: record.number, ...(record.repo ? { repo: record.repo } : {}),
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
  dueAt.set(key, Date.now() + followDelayMs(0))
  // Unfollowed while the read was in flight: the answer is no longer wanted.
  if (!isFollowing(record)) return
  const signature = signatureOf(detail)
  const events = followEvents(record.signature, signature)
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
