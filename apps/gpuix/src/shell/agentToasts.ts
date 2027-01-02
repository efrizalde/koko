import { sideOwner } from '../dock/sideNavigation.ts'
import { environmentKey } from './environment.ts'
// Agent event toasts (desktop `state/rpc.ts` `announce`): a turn that finishes or
// fails, or an agent that needs an approval or an answer, while the reader is not
// looking at that thread. Finished and failed toasts last 6 s; approval and
// question toasts stay until answered (and go when `approval_resolved` arrives, or once the reader looks at that thread:
// the card itself is then on screen and the toast would only cover its buttons).
//
// The same rules as the desktop: top-level threads only, nothing for events that
// predate this window, one announcement per event sequence, the done toast once
// per turn, and nothing at all when the daemon's `notifications` setting is off.
// A done announcement quotes the settled turn's last reply (its first line,
// Markdown stripped); reply text landing a moment after settle is waited for
// briefly, and a newer turn or an archive supersedes the announcement.
// A delegated agent's question or approval is announced on its top-level thread
// ("Fix login · Parser audit needs your input"), since nobody watches the agent's own thread.
// Questions say "Needs your input", approvals "Needs approval: …".
import type { ApprovalRequest, Problem, ProviderKind, Settings, Thread, ThreadEvent, ThreadId } from '../../../../packages/koko-client/src/types.ts'
import { describeTurnFailure } from '../../../../packages/koko-client/src/problems.ts'
import { IdleCompactionTurns } from '../../../../packages/koko-client/src/compaction.ts'
import { DONE_GENERIC_BODY } from '../../../../packages/koko-client/src/notificationQuote.ts'
import { DoneQuotes } from './doneQuote.ts'
import { openThread } from '../nav/history.ts'
import { getPals } from '../pals/store.ts'
import { markNotificationOpen } from '../transcript/openAtLast.ts'
import { onLiveEvent, setSnoozeWakeNotifier } from '../nav/live.ts'
import { snoozeWakeOsNotice } from '../nav/wake.ts'
import { getNav, subscribeNav } from '../nav/store.ts'
import { notifications } from '../native/notifications.ts'
import { isWindowVisible } from '../native/visibility.ts'
import { expandRequest } from '../requests/collapse.ts'
import { getClient, getPane, getPaneIds, getState, getFocusedPaneId, setPane, subscribe } from '../state.ts'
import { isWindowFocused } from './window.ts'
import { toast } from './toasts.tsx'
import { startReceivedNotices } from '../machines/utilities.ts'
import { questionLine, waitingLine } from './waitingLine.ts'
import { agentName } from '../requests/model.ts'
import { createThreadNotices } from './threadNotices.ts'
import { agentNoticeAllowed, type AgentNoticeKind } from './agentNoticeModel.ts'

const DONE_MS = 6000

/** The top-level thread a delegated agent works for, or null for a thread that is not a delegated agent. */
function rootOf(threadId: ThreadId): { root: Thread; child: Thread } | null {
  const children = getNav().children
  const child = children[threadId]
  if (!child?.delegation) return null
  let cursor: Thread | undefined = child
  for (let depth = 0; cursor && depth < 8; depth++) {
    const parent: ThreadId | null | undefined = cursor.parent_thread_id
    if (!parent) return null
    const top = getState().threads.find((t) => t.id === parent)
    if (top) return { root: top, child }
    cursor = children[parent]
  }
  return null
}

/** A thread this window knows: a top-level one, or a delegated child it follows. */
const knownThread = (id: string) => getState().threads.some((t) => t.id === id) || !!getNav().children[id]

let started = false
let owner: ReturnType<typeof getClient> = null
let stops: (() => void)[] = []
/** Follow the daemon's events. Called once by the app shell, after `startLive()`. */

/** What a notification says about a failed turn: its plain headline when the daemon named the cause ("Claude Code is signed out"), else the agent's own text. */
function failureLine(event: { error: string; problem?: Problem | null }, provider: ProviderKind): string {
  return describeTurnFailure(event, { provider })?.title ?? `Failed: ${event.error}`
}

export function startAgentToasts() {
  const client = getClient()
  if (!client) return
  if (started && owner === client) return
  for (const stop of stops) stop()
  stops = []
  owner = client
  started = true
  const startedAt = Date.now()
  // Files that arrive from another machine (U1): a notice with Show in folder.
  try { stops.push(startReceivedNotices()) } catch { /* the machine hub is not ready: no notices */ }
  const announced = new Map<ThreadId, number>()
  /** Waiting toasts on screen, by thread. */
  const waiting = new Map<ThreadId, Set<string>>()
  let watch: ReturnType<typeof setInterval> | null = null
  const isViewing = (threadId: ThreadId) => {
    const nav = getNav()
    return getState().selectedId === threadId && nav.page === 'home' && !nav.settingsOpen && isWindowVisible() && isWindowFocused()
  }
  const forget = (threadId: ThreadId, id: string) => {
    const ids = waiting.get(threadId)
    ids?.delete(id)
    if (ids && !ids.size) waiting.delete(threadId)
    if (!waiting.size && watch) { clearInterval(watch); watch = null }
  }
  /** What each thread's system notification announces, so an answered approval withdraws only its own. */
  const notices = createThreadNotices()
  // Window focus has no event here, so a short check runs only while a waiting toast is up.
  const clearViewed = () => {
    for (const [threadId, ids] of [...waiting]) {
      if (!isViewing(threadId)) continue
      for (const id of [...ids]) { toast.dismiss(id); forget(threadId, id) }
      // The card is on screen now; the system notification that asked for it has done its job.
      if (notices.viewed(threadId)) void notifications.dismiss(threadId)
    }
  }
  stops.push(subscribeNav(() => { if (waiting.size) clearViewed() }))
  stops.push(subscribe(() => { if (waiting.size) clearViewed() }))
  stops.push(() => { if (watch) clearInterval(watch); watch = null; waiting.clear() })
  const finished = new Map<ThreadId, string>()
  /** Done announcements quoting their turn's reply, waiting briefly for late reply text. */
  const doneQuotes = new DoneQuotes()
  stops.push(() => doneQuotes.dispose())
  type Target = { environment: string; thread: string; owner?: string; requestId?: string }
  const targets = new Map<string, Target>()
  const openTarget = ({ thread, owner, requestId }: Target) => {
    markNotificationOpen(thread)
    openThread(thread, undefined, null, owner)
    if (requestId && getState().selectedId === thread && !getState().selectedMachineId) {
      expandRequest(requestId)
      setPane(getFocusedPaneId(), { selectedRequestId: requestId })
    }
  }
  stops.push(notifications.onClick(id => {
    // A click on a post older than the remembered ones reports its group, which is the thread (`group` below).
    const target = targets.get(id) ?? (knownThread(id) ? { environment: environmentKey(), thread: id } : undefined)
    // The native delegate activates the app/window. Never open a thread on a
    // different daemon after an environment switch.
    if (target?.environment === environmentKey()) openTarget(target)
  }))
  let enabled = true
  let needsYouOnly = false

  const readSettings = (settings: Settings | undefined) => {
    if (!settings) return
    enabled = settings.notifications !== false
    needsYouOnly = settings.notifications_needs_you_only === true
  }
  const allowed = (kind: AgentNoticeKind) => agentNoticeAllowed(kind, { enabled, needsYouOnly })
  const load = () => void client.call('settings.get', {}).then(readSettings, () => {})
  stops.push(client.onNotification('settings.changed', (params) => readSettings((params as { settings?: Settings } | null)?.settings)))
  stops.push(client.onStatus((status) => {
    if (status === 'open') load()
  }))
  if (client.status === 'open') load()

  // A snooze the user set ending is their own reminder, not agent noise, so
  // the agent notification switches do not gate it: system permission and an
  // unfocused window do, like the posts above. `noteSnoozeWake` already
  // deduped this wake and showed the in-app toast.
  stops.push(setSnoozeWakeNotifier((thread) => {
    const notice = snoozeWakeOsNotice(thread, isWindowFocused())
    if (!notice || getClient() !== client) return
    targets.set(notice.id, { environment: environmentKey(), thread: thread.id })
    if (targets.size > 256) targets.delete(targets.keys().next().value!)
    void notifications.requestPermission().then(status => {
      if (status === 'granted' && getClient() === client && !isWindowFocused()) {
        return notifications.post(notice).then(posted => {
          if (process.env.KOKO_DEBUG_NOTIFICATIONS) console.error('[notifications] posted', posted, notice.id, notice.title, notice.body)
        })
      }
      if (process.env.KOKO_DEBUG_NOTIFICATIONS) console.error('[notifications] not posted', status)
    }).catch(error => console.error('[notifications]', error))
  }))

  // Koko's own compactions of idle threads: their notice row in the thread is all they say.
  const consultations = new Map<string, { lane: string; name: string; questions: Set<string> }>()
  const resolveRequest = (thread: string, request: string) => {
    const id = `agent-input:${request}`
    forget(thread, id)
    if (notices.resolved(thread, request)) void notifications.dismiss(thread)
    toast.dismiss(id)
  }
  const idleCompactions = new IdleCompactionTurns()
  stops.push(onLiveEvent((event: ThreadEvent) => {
    if (getClient() !== client) return
    if (idleCompactions.silent(event)) return
    if (event.kind === 'pal_consultation_started') {
      consultations.set(event.consultation_id, { lane: event.lane_thread_id, name: event.pal_name, questions: new Set() })
      return
    }
    if (event.kind === 'pal_consultation_completed') {
      if (event.status === 'stopped' || event.status === 'failed') {
        for (const id of consultations.get(event.consultation_id)?.questions ?? []) resolveRequest(event.thread_id, id)
      }
      consultations.delete(event.consultation_id)
      return
    }
    if (event.kind === 'assistant_message_completed' && event.origin.kind === 'root') {
      doneQuotes.reply(event.thread_id, event.message_id, event.text, event.seq)
      return
    }
    if (event.kind === 'turn_started') {
      doneQuotes.turnStarted(event.thread_id, event.seq)
      return
    }
    if (event.kind === 'thread_archived') {
      doneQuotes.archived(event.thread_id)
      return
    }
    if (event.kind === 'approval_resolved') return resolveRequest(event.thread_id, event.approval_id)
    if (event.kind === 'async_questions_answered' && event.request_id.startsWith('pal:')) return resolveRequest(event.thread_id, event.request_id)
    const asyncId = event.kind === 'async_questions_requested' && event.request.id.startsWith('pal:') ? event.request.id : undefined
    const requestId = event.kind === 'approval_requested' || event.kind === 'user_input_requested' ? event.approval.id : asyncId
    const asking = asyncId ? consultations.get(asyncId.split(':')[1]!) : undefined
    if (asyncId) asking?.questions.add(asyncId)
    const kind =
      event.kind === 'turn_failed'
        ? 'failed'
        : requestId
          ? 'blocked'
          : event.kind === 'turn_completed' && event.stop_reason === 'completed' && !event.quiet
            ? 'done'
            // The limit reset and a waiting thread is going again: its own line says on which account.
            : event.kind === 'account_wait_ended' && !event.cancelled
              ? 'resumed'
              : null
    if (!kind || !allowed(kind)) return
    const own = getState().threads.find((t) => t.id === event.thread_id)
    // Child and subagent threads are not in the list: the desktop's `threadCanNotify`. A delegated agent's request is the exception.
    const delegated = !own && kind === 'blocked' ? rootOf(event.thread_id) : null
    const thread = own ?? delegated?.root
    if (!thread) return
    // A delegated agent speaks under its own name ("Parser audit is waiting for your answer").
    const delegatedName = delegated ? delegated.child.title || 'An agent' : undefined
    // Replayed history updates the transcript without replaying old alerts.
    if (Date.parse(event.at) < startedAt || event.seq <= (announced.get(event.thread_id) ?? 0)) return
    announced.set(event.thread_id, event.seq)
    const nav = getNav()
    // On screen in any pane, not just the focused one: its own transcript already shows the result.
    const onScreen = (id: ThreadId) => getState().selectedId === id || getPaneIds().some((paneId) => getPane(paneId)?.selectedId === id)
    const viewing = (onScreen(event.thread_id) || (!!delegated && onScreen(thread.id))) && nav.page === 'home' && !nav.settingsOpen
    if (viewing && isWindowVisible() && isWindowFocused()) return
    if (kind === 'done') {
      if (event.turn_id && finished.get(event.thread_id) === event.turn_id) return
      if (event.turn_id) finished.set(event.thread_id, event.turn_id)
    }
    const title = thread.title || 'Thread'
    const named = agentName(thread.provider.kind)
    const lane = event.kind === 'approval_requested' || event.kind === 'user_input_requested' ? event.approval.thread_id : null
    const palName = lane && lane !== event.thread_id
      ? [...consultations.values()].find(row => row.lane === lane)?.name
        ?? getPals().pals.find(p => p.consultation_thread_ids?.includes(lane))?.profile.name ?? 'A Pal'
      : undefined
    const agent = (asyncId ? asking?.name ?? 'A Pal' : palName) ?? delegatedName ?? named.charAt(0).toUpperCase() + named.slice(1)
    // One announcement: the system notification when the window is unfocused, the toast unless the
    // thread is already on screen. Done announcements may deliver a few seconds late (below), so
    // focus and viewing are re-read at delivery, not captured from the event.
    const deliver = (body: string) => {
      if (!allowed(kind) || getClient() !== client) return
      const current = getState().threads.find((t) => t.id === event.thread_id) ?? thread
      const navNow = getNav()
      const viewingNow = (onScreen(event.thread_id) || (!!delegated && onScreen(thread.id))) && navNow.page === 'home' && !navNow.settingsOpen
      if (viewingNow && isWindowVisible() && isWindowFocused()) return
      const currentTitle = current.title || title
      const target = { environment: environmentKey(), thread: event.thread_id, owner: sideOwner(own), requestId }
      if (!isWindowFocused()) {
        const id = `agent:${event.thread_id}:${event.seq}`
        targets.set(id, target)
        if (targets.size > 256) targets.delete(targets.keys().next().value!)
        void notifications.requestPermission().then(status => {
          if (status === 'granted' && getClient() === client && allowed(kind) && !isWindowFocused()) {
            return notifications.post({ id, title: currentTitle, body, group: event.thread_id }).then(posted => {
              if (posted) notices.posted(event.thread_id, requestId ?? null)
              if (process.env.KOKO_DEBUG_NOTIFICATIONS) console.error('[notifications] posted', posted, id, currentTitle, body)
            })
          }
          if (process.env.KOKO_DEBUG_NOTIFICATIONS) console.error('[notifications] not posted', status)
        }).catch(error => console.error('[notifications]', error))
      }
      // Visible but not focused: the system notification above says it, and a toast would only sit on the page being read.
      if (viewingNow && isWindowVisible()) return
      const open = { label: target.owner ? 'Open side chat' : getPals().threadIds.has(event.thread_id) ? 'Open Pal' : 'Open thread', onClick: () => openTarget(target) }
      if (requestId) {
        const id = `agent-input:${requestId}`
        waiting.set(event.thread_id, (waiting.get(event.thread_id) ?? new Set()).add(id))
        watch ??= setInterval(clearViewed, 1000)
        toast(currentTitle, {
          id,
          description: body,
          duration: Infinity,
          action: open,
        })
      } else {
        toast(currentTitle, {
          id: `agent:${event.thread_id}:${event.seq}`,
          description: body,
          duration: DONE_MS,
          action: open,
        })
      }
    }
    if (kind === 'done') {
      // Quote the settled turn's last reply; failure and approval announcements never wait.
      doneQuotes.completed(event.thread_id, event.kind === 'turn_completed' ? event.terminal_message_id ?? null : null, deliver)
      return
    }
    deliver(event.kind === 'turn_failed' ? failureLine(event, thread.provider.kind)
      : event.kind === 'approval_requested' ? waitingLine(event.approval, agent)
      : event.kind === 'user_input_requested' ? questionLine(event.approval, agent)
      : asyncId ? `${agent} asked a question`
      : event.kind === 'account_wait_ended' ? event.text : DONE_GENERIC_BODY)
  }))
}

