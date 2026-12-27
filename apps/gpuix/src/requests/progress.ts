// Live state of the daemon's multi-step request cards (sign-in, permission, a question with a deadline), keyed by approval id.
// The daemon pushes `requests.progress`; `requests.progress` (the method) lists every live card on connect, and a card asks again
// when it mounts. Tiny and never persisted: an entry goes when its approval resolves. A `terminal` item has no card: its
// terminal opens as a tab of the thread, once. This computer's daemon is followed all the time; a card of another machine's
// thread follows that machine while it is mounted (`followThreadProgress`), so its sign-in moves on and its terminal opens.
// A question deadline follows in the shell until it resolves (`followDeadlineProgress`), past the card leaving.
import { useSyncExternalStore } from 'react'
import { REQUESTS_PROGRESS_NOTIFICATION, type RequestProgress, type ThreadEvent } from '../../../../packages/koko-client/src/types.ts'
import { onLiveEvent } from '../nav/live.ts'
import { getPaneIds, getPaneState, localClient, threadClient } from '../state.ts'
import { openTerminalTab } from '../tabs/open.ts'
import { formatCountdown } from '../../../../packages/koko-client/src/requestCards.ts'
import { armDeadlineSpoken, cancelDeadlineSpoken, deadlineSpokenEntries, offerDeadlineSpoken, resolveDeadlineSpoken } from './deadlineSpoken.ts'

const items = new Map<string, RequestProgress>()
const listeners = new Set<() => void>()
/** Terminals already opened as tabs: a reconnect's refresh must not reopen one the reader closed. */
const openedTerminals = new Set<string>()
/** Shell follows for question deadlines, by approval id: they outlive the card until the approval resolves. */
interface DeadlineHold { threadId: string; stop: (() => void) | null; local: boolean; confirmed: boolean; absentSeen: boolean }
const deadlineHolds = new Map<string, DeadlineHold>()
const emit = () => { for (const listener of listeners) listener() }

export const getRequestProgress = (approvalId: string): RequestProgress | null => items.get(approvalId) ?? null

const subscribe = (listener: () => void) => { listeners.add(listener); return () => { listeners.delete(listener) } }
export function useRequestProgress(approvalId: string): RequestProgress | null {
  return useSyncExternalStore(subscribe, () => items.get(approvalId) ?? null)
}

/** Whether `next` is older than what is kept (a slow list read racing a notification). */
export function isStale(kept: Pick<RequestProgress, 'updated_at'> | undefined, next: Pick<RequestProgress, 'updated_at'>): boolean {
  if (!kept) return false
  const a = Date.parse(kept.updated_at), b = Date.parse(next.updated_at)
  return !Number.isNaN(a) && !Number.isNaN(b) && b < a
}

export function applyProgress(next: RequestProgress, options: { openTerminal?: boolean } = {}) {
  if (next.terminal && options.openTerminal !== false && !openedTerminals.has(next.terminal.id)) {
    openedTerminals.add(next.terminal.id)
    // A sign-in's terminal is the reader's own choice (row 2); a run-in-terminal arrives unasked, so it never takes the keyboard.
    openTerminalTab(next.thread_id, { id: next.terminal.id, title: next.terminal.title || undefined }, { focus: next.kind === 'login' })
  }
  if (next.kind === 'terminal') return
  const previous = items.get(next.approval_id)
  if (isStale(previous, next)) return
  items.set(next.approval_id, next)
  emit()
  // The shell owns a question deadline's warning and expiry timers, so
  // they survive the card and pane leaving. Asking arms or rearms from
  // `ends_at`; paused and held cancel until a resume arms a new one.
  if (next.kind === 'question') {
    const hold = deadlineHolds.get(next.approval_id)
    if (hold?.stop) { hold.confirmed = true; hold.absentSeen = false }
    // A phase change speaks from the shell too, so pause, hold, and
    // resume are heard after the card leaves. A first sighting already
    // paused or held speaks that current state too: those lines need no
    // default label, and the card may already have left. A first running
    // sighting stays with the card, which knows the default's label. A
    // mounted card offering the same phase is deduped by the spoken store.
    if ((previous?.kind === 'question' && previous.phase !== next.phase)
      || (previous?.kind !== 'question' && (next.phase === 'paused' || next.phase === 'held'))) {
      const remainingMs = next.phase === 'held' ? 0
        : next.phase === 'paused' ? Math.max(0, next.remaining_ms ?? (previous?.ends_at ? Date.parse(previous.ends_at) - Date.now() : 0))
        : Math.max(0, next.ends_at ? Date.parse(next.ends_at) - Date.now() : 0)
      offerDeadlineSpoken(next.approval_id, {
        phase: next.phase === 'asking' ? 'running' : next.phase === 'paused' ? 'paused' : 'held',
        chosen: deadlineSpokenEntries().get(next.approval_id)?.chosen ?? null,
        time: formatCountdown(remainingMs),
        remainingMs,
      })
    }
    if (next.phase === 'asking' && next.ends_at) armDeadlineSpoken(next.approval_id, { endsAt: next.ends_at })
    else if (next.phase === 'paused' || next.phase === 'held') cancelDeadlineSpoken(next.approval_id)
  }
}

export function forgetProgress(approvalId: string) {
  deadlineHolds.get(approvalId)?.stop?.()
  deadlineHolds.delete(approvalId)
  cancelDeadlineSpoken(approvalId)
  if (items.delete(approvalId)) emit()
}

/** A deadline answer the daemon made itself carries `auto` in its response. */
function autoDeadlineAnswer(event: Extract<ThreadEvent, { kind: 'approval_resolved' }>): boolean {
  if (event.decision.decision !== 'submit') return false
  const response = event.decision.response
  if (!response || typeof response !== 'object' || Array.isArray(response)) return false
  const auto = (response as Record<string, unknown>).auto
  return !!auto && typeof auto === 'object' && !Array.isArray(auto)
}

function resolveProgress(event: Extract<ThreadEvent, { kind: 'approval_resolved' }>) {
  const progress = items.get(event.approval_id)
  const knownDeadline = progress?.kind === 'question'
    && (!!progress.ends_at || progress.remaining_ms != null || progress.phase === 'paused' || progress.phase === 'held')
  forgetProgress(event.approval_id)
  // Auto is expiry and speaks. A person's answer, a decline, or a restart
  // silences undelivered deadline lines instead of letting a timer speak.
  resolveDeadlineSpoken(event.approval_id, autoDeadlineAnswer(event), knownDeadline)
}

type Client = NonNullable<ReturnType<typeof localClient>>
type Resolve = (threadId: string | null | undefined) => Client | null
/** The client of the machine that owns a thread (`threadClient`); tests replace it. */
let resolveClient: Resolve = (threadId) => threadClient(threadId)
export function setProgressClients(resolve: Resolve | null) { resolveClient = resolve ?? ((threadId) => threadClient(threadId)) }

const ownerOf = (threadId: string | null | undefined): Client | null => { try { return resolveClient(threadId) } catch { return null } } // that machine is offline

/** Read the live cards (all of them, or one thread's) and fold them in. */
export async function refreshProgress(threadId?: string): Promise<void> {
  const client = threadId ? ownerOf(threadId) : localClient()
  if (!client || client.status !== 'open') return
  try {
    const { items: list } = await client.call('requests.progress', threadId ? { thread_id: threadId } : {})
    for (const item of list) applyProgress(item)
    reconcileDeadlineHolds(list, threadId)
  } catch { /* an older daemon has no request progress: the cards keep their asking state */ }
}

/**
 * A successful progress list is the live cards in its scope. A followed
 * deadline in it is confirmed live, so its shell timers may speak. One
 * missing from it resolved before the follow could hear it (while that
 * machine was away, or before the first follow): settle it silently
 * instead of letting an armed timer speak a false expiry, and release
 * the follow so neither leaks. One absent read is not proof on its own,
 * since a card can reach the client a moment before the daemon lists
 * it, so a second absent read settles it.
 */
function reconcileDeadlineHolds(list: RequestProgress[], threadId?: string): void {
  for (const [approvalId, hold] of [...deadlineHolds]) {
    if (!hold.stop) continue
    if (threadId ? hold.threadId !== threadId : !hold.local) continue
    if (list.some(item => item.approval_id === approvalId)) {
      hold.confirmed = true
      hold.absentSeen = false
    } else if (hold.absentSeen) {
      forgetProgress(approvalId)
      resolveDeadlineSpoken(approvalId, false, true)
    } else {
      hold.absentSeen = true
      setTimeout(() => { if (deadlineHolds.get(approvalId) === hold) void refreshProgress(hold.threadId) }, 500)
    }
  }
}

/** The thread a card belongs to: the live progress, else the panes showing it. */
const threadOfApproval = (approvalId: string) =>
  items.get(approvalId)?.thread_id ?? getPaneIds().flatMap(id => getPaneState(id).open.pendingApprovals).find(a => a.id === approvalId)?.thread_id

/** A button that is not an answer (`requests.act`), sent to the machine that owns the card's thread. Throws when it can't be
 *  sent; what the button did arrives as progress, which is read again once the daemon has it. */
export async function actOnRequest(approvalId: string, action: string, value?: string, threadId = threadOfApproval(approvalId)): Promise<void> {
  const client = ownerOf(threadId)
  if (!client) throw new Error('Koko is not connected. Reconnect, then try again.')
  await client.call('requests.act', { approval_id: approvalId, action, ...(value === undefined ? {} : { value }) })
  // The daemon handles the press after answering; a remote card may also have missed a notification while it reconnected.
  if (threadId) void refreshProgress(threadId)
}

/** Clients of other machines whose request progress is followed, with the threads whose cards are mounted. */
const followed = new Map<Client, { threads: Map<string, number>; stops: (() => void)[] }>()

/**
 * Follow the request progress of the machine that owns `threadId` while a card of it is mounted. This computer's daemon is
 * always followed (`startRequestProgress`); another machine's pushes its own `requests.progress` notifications, and a
 * reconnect reads its cards again. Returns the stop for the card's unmount.
 */
export function followThreadProgress(threadId: string): () => void {
  const client = ownerOf(threadId)
  void refreshProgress(threadId)
  if (!client || client === owner) return () => {}
  let entry = followed.get(client)
  if (!entry) {
    const threads = new Map<string, number>()
    entry = {
      threads,
      stops: [
        client.onNotification(REQUESTS_PROGRESS_NOTIFICATION, (params) => {
          const next = params as RequestProgress | null
          if (next && typeof next === 'object' && threads.has(next.thread_id)) applyProgress(next)
        }),
        client.onStatus((status) => { if (status === 'open') for (const id of threads.keys()) void refreshProgress(id) }),
        // A manual answer, decline, restart, or auto expiry on that
        // machine resolves the approval without a progress push. The
        // shell timers must learn it, or they speak a wrong expiry.
        // The subscription replays from its cursor on reconnect.
        (() => {
          const sub = client.subscribeEvents?.({ include_tool_output: false }, (event) => {
            if (event.kind === 'approval_resolved' && threads.has(event.thread_id)) resolveProgress(event)
          })
          return () => sub?.unsubscribe()
        })(),
      ],
    }
    followed.set(client, entry)
  }
  const { threads } = entry
  threads.set(threadId, (threads.get(threadId) ?? 0) + 1)
  let stopped = false
  return () => {
    if (stopped) return
    stopped = true
    const left = (threads.get(threadId) ?? 1) - 1
    if (left > 0) threads.set(threadId, left)
    else threads.delete(threadId)
    if (threads.size === 0) {
      for (const stop of followed.get(client)?.stops ?? []) stop()
      followed.delete(client)
    }
  }
}

/**
 * Follow a question deadline in the shell until its approval resolves.
 * The card calls this on mount; leaving the pane or card does not stop
 * it, so a remote machine's pause, hold, resume, and manual or auto
 * answer still reach the shell timers. Local deadlines already follow
 * through `startRequestProgress`. Released by `resolveProgress`, or by
 * `reconcileDeadlineHolds` when it resolved before the follow heard it.
 *
 * Returns whether the deadline is confirmed live in a progress list.
 * Until it is, the card must not arm shell timers or speak warning or
 * expiry from its stale `ends_at`: the deadline may already have
 * resolved while that machine was away, and nothing could cancel a
 * timer armed then. The confirming read arms from the daemon's own
 * `ends_at`, pause, or hold instead.
 */
export function followDeadlineProgress(threadId: string, approvalId: string): boolean {
  const held = deadlineHolds.get(approvalId)
  if (held?.stop) return held.confirmed
  const client = threadId ? ownerOf(threadId) : null
  // That machine is away: keep the hold pending and retry on the next
  // call (the card calls again when its thread comes live), rather
  // than arming shell timers nothing can ever cancel.
  if (!client) {
    deadlineHolds.set(approvalId, { threadId, stop: null, local: false, confirmed: false, absentSeen: false })
    cancelDeadlineSpoken(approvalId)
    return false
  }
  const local = client === owner || client === localClient()
  // Progress already seen for this approval is proof it is live; the
  // follow established here hears its resolution from now on.
  const confirmed = items.get(approvalId)?.kind === 'question'
  deadlineHolds.set(approvalId, {
    threadId,
    stop: local ? () => {} : followThreadProgress(threadId),
    local,
    confirmed,
    absentSeen: false,
  })
  if (local && !confirmed) void refreshProgress(threadId)
  return confirmed
}

let owner: Client | null = null
let stops: (() => void)[] = []
/** Follow the daemon's request progress. Called by the app shell with the other live feeds (`startAgentToasts`). */
export function startRequestProgress() {
  const client = localClient() // local machine only: other machines' request progress is not followed here
  if (!client || owner === client) return
  for (const stop of stops) stop()
  owner = client
  items.clear()
  emit()
  stops = [
    client.onNotification(REQUESTS_PROGRESS_NOTIFICATION, (params) => applyProgress(params as RequestProgress)),
    client.onStatus((status) => { if (status === 'open') void refreshProgress() }),
    onLiveEvent((event: ThreadEvent) => { if (event.kind === 'approval_resolved') resolveProgress(event) }),
  ]
  if (client.status === 'open') void refreshProgress()
}
