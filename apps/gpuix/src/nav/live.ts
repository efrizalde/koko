import { ChildLoads } from './childLoads.ts'
import { applyUsageLimits as applyLimits } from './limits.ts'
import { notePendingAgentUpdateWait } from '../composer/pending.ts'
import { environmentKey } from '../shell/environment.ts'
// Keeps the thread panel live, like the desktop's `state/rpc.ts`:
//
// - one events subscription for every thread folds `thread_created`,
//   `thread_updated` and `thread_archived` into the lists, so status glyphs,
//   pins, titles and new threads appear without a refetch;
// - provider subagents and delegated children (left out of `threads.list`) are
//   fetched per parent while it has agents at work, and then follow events;
// - background activity (working, monitoring) comes from `threads.list`, re-read
//   shortly after runtime tasks change;
// - a turn that completes while its thread is not open marks it unread;
// - plan limits follow `usage.limits` and `usage.limits.changed`;
// - the other machines' threads follow their own event streams (`remoteLive.ts`), only while another machine is connected.
//
// Text deltas cost one switch here and nothing else: no state changes, no render,
// beyond the live-progress fold (#658, #745), which re-sorts only when a run
// anchors, re-anchors on a real event, or clears; steady ticks never move rows.
import { mkdirSync, readFileSync, renameSync, writeFileSync } from 'node:fs'
import path from 'node:path'
import { createHash } from 'node:crypto'
import { isChildThread, isInboundThread, isRemoteChildThread } from '../../../../packages/koko-client/src/subagents.ts'
import { isChildWorking } from '../../../../packages/koko-client/src/delegations.ts'
import { IdleCompactionTurns } from '../../../../packages/koko-client/src/compaction.ts'
import {
  TERMINAL_VISIBILITY_FEATURE,
  THREADS_UNREAD_CHANGED_NOTIFICATION,
  USAGE_LIMITS_CHANGED_NOTIFICATION,
  type Settings,
  type Thread,
  type ThreadActivitySummary,
  type ThreadEvent,
  type ThreadId,
  type ThreadsUnreadChangedNotification,
  type UsageLimitsResult,
} from '../../../../packages/koko-client/src/types.ts'
import { forgetOriginChild, forgetThreadTranscript, getClient, getState, noteConfirmedArchive, noteConfirmedThread, noteOriginChild, onThreadActivity, reconcileArchivedTranscripts, refreshListActivity, selectThread, set, subscribe } from '../state.ts'
import { DEFAULT_FILTER, getNav, setNav, subscribeNav, type NavState } from './store.ts'
import { followSpaces, loadSpaces } from '../spaces/store.ts'
import { followWorkspaceProgress } from '../groups/store.ts'
import { followSessionProgress } from '../transcript/sessionProgress.ts'
import { gpuixConfigDir } from '../platform/os.ts'
import { rememberedActivitySections } from '../sidebar/activity.ts'
import { toast } from '../shell/toasts.tsx'
import { machineHub } from '../machines/index.ts'
import { startAttentionClock } from './attentionClock.ts'
import { applyManualMarks } from './manualUnread.ts'
import { noteMentionEvent } from './mentions.ts'
import { parseMentionReminders } from '../../../../packages/koko-client/src/mentionReminders.ts'
import { followCursorUpdate } from './cursorUpdate.ts'
import { isWindowVisible, onWindowVisibility } from '../native/visibility.ts'
import { isWindowFocused } from '../shell/window.ts'
import { reloadComposerCatalogs } from '../composer/store.ts'
import { createProviderFollowUp, followProviderRefresh } from '../../../../packages/koko-client/src/providerFollowUp.ts'
import { RemoteLive, activityMaps, withRemote } from './remoteLive.ts'
import { liveProgress } from '../liveProgress.ts'
import { byPinnedThenNewest } from '../machines/merged.ts'
import { remoteChildStore } from './remoteChildren.ts'
import { RemoteDelegations, remoteDelegationStore } from './remoteDelegations.ts'
import { followSnoozeWakes } from './wake.ts'

const LIMITS_POLL_MS = 60_000
const ACTIVITY_DEBOUNCE_MS = 600

const byRecent = byPinnedThenNewest

/** Re-sort the listed threads after a run anchor moves or clears (#745); a no-op when the order stands. */
function resortThreads() {
  const threads = getState().threads
  const sorted = [...threads].sort(byPinnedThenNewest)
  if (sorted.some((thread, index) => thread !== threads[index])) set({ threads: sorted })
}

/** Fields a sidebar row shows; children re-render only when one of these changes (`state/subagents.ts` `sidebarKey`). */
const childKey = (t: Thread) =>
  `${t.id}|${t.title}|${t.status}|${t.parent_thread_id ?? ''}|${t.provider.kind}|${t.subagent?.status}|${t.subagent?.started_at}|${t.subagent?.completed_at ?? ''}|${t.delegation?.status ?? ''}|${t.delegation?.started_at ?? ''}|${t.delegation?.completed_at ?? ''}`

/** Fields the panel, title bar and palette show for a top-level thread. */
const threadKey = (t: Thread) =>
  `${t.title}|${t.status}|${t.pinned}|${(t.tags ?? []).join(',')}|${t.older_at ?? ''}|${!!t.keep_out_of_older}|${t.snoozed_until ?? ''}|${!!t.snoozed_indefinitely}|${t.snooze_woke_at ?? ''}|${t.last_turn_attention ?? ''}|${t.problem ?? ''}|${t.updated_at}|${t.project_id}|${t.coordinator_project_id ?? ''}|${t.worktree?.branch ?? ''}|${t.provider.kind}|${t.model ?? ''}|${t.effort ?? ''}|${t.permission_mode}`

/** Threads archived here or by an event, with the event's sequence (Infinity until it arrives): a late `thread_updated`
 *  must not bring their rows back. Only an update after the archive (`threads.unarchive`) does. */
const archived = new Map<ThreadId, number>()
export function markArchived(id: ThreadId) {
  if (!archived.has(id)) archived.set(id, Infinity)
}
/** The thread came back (`threads.unarchive`): its rows may return. */
export function markUnarchived(id: ThreadId) {
  archived.delete(id)
}

/** Posts the system reminder for a deadline wake (`shell/agentToasts.ts` owns
 * the native notification surface and its click targets). Registered once by
 * the app shell; a wake before that still gets its toast and unread mark. */
let snoozeWakeNotifier: ((thread: Thread) => void) | null = null
export function setSnoozeWakeNotifier(notifier: ((thread: Thread) => void) | null): () => void {
  snoozeWakeNotifier = notifier
  return () => { if (snoozeWakeNotifier === notifier) snoozeWakeNotifier = null }
}

/** A deadline wake (`snooze_woke_at`): resurface as unread with at most one
 * reminder per snooze, however many restarts or list reads see the marker. */
export function noteSnoozeWake(thread: Thread) {
  if (!thread.snooze_woke_at || getNav().snoozeWokeSeen[thread.id] === thread.snooze_woke_at) return
  const nav = getNav()
  const state = getState()
  // Threads from another machine carry their machine id: only the exact selected thread counts as open.
  const machine = (thread as Thread & { machineId?: string }).machineId
  const selected = state.selectedId === thread.id && (state.selectedMachineId ?? undefined) === machine
  setNav({
    snoozeWokeSeen: { ...nav.snoozeWokeSeen, [thread.id]: thread.snooze_woke_at },
    ...(selected ? {} : { unread: { ...nav.unread, [thread.id]: true as const } }),
  })
  if (selected) return
  toast(`Snooze ended: ${thread.title || 'Untitled'}`, {
    id: `snooze-woke:${thread.id}:${thread.snooze_woke_at}`,
    duration: 8000,
    action: { label: 'Open', onClick: () => void selectThread(thread.id, machine) },
  })
  snoozeWakeNotifier?.(thread)
}

/** Exported for tests: folds one `thread_created`/`thread_updated` event's thread into the lists. */
export function upsertThread(thread: Thread) {
  // A record thread only audits tool calls another machine made here: list reads hide it, and a live
  // event must never surface it either. Drop any row a stray path already listed.
  if (isInboundThread(thread)) {
    const threads = getState().threads
    if (threads.some((t) => t.id === thread.id && !t.machineId)) set({ threads: threads.filter((t) => t.id !== thread.id || t.machineId) })
    if (getNav().children[thread.id]) {
      const children = { ...getNav().children }
      delete children[thread.id]
      setNav({ children })
    }
    return
  }
  if (thread.status === 'archived') { markArchived(thread.id); forgetThreadTranscript(thread.id) }
  else if (archived.has(thread.id)) return
  if (isChildThread(thread)) {
    // A child a thread of another machine started here is nested under that thread with the merged lists (`state.ts`).
    if (isRemoteChildThread(thread) && noteOriginChild(thread)) return
    const children = getNav().children
    const current = children[thread.id]
    if (thread.status === 'archived') {
      if (!current) return
      const next = { ...children }
      delete next[thread.id]
      return setNav({ children: next })
    }
    if (current && childKey(current) === childKey(thread)) {
      // Progress only: keep the newest object without waking the panel.
      children[thread.id] = thread
      return
    }
    // A child that left after finishing and now works again (a delegated child re-woken by a message) is listed again,
    // and holds its check again when it next settles.
    const dismissed = getNav().dismissed
    if (dismissed[thread.id] && isChildWorking(thread)) {
      const kept = { ...dismissed }
      delete kept[thread.id]
      return setNav({ children: { ...children, [thread.id]: thread }, dismissed: kept })
    }
    return setNav({ children: { ...children, [thread.id]: thread } })
  }
  // This is the machine the user is at: a thread of another machine with the same id is not this one (`remoteLive.ts`).
  const threads = getState().threads
  const index = threads.findIndex((t) => t.id === thread.id && !t.machineId)
  if (index >= 0 && threads[index]!.last_seq > thread.last_seq) return
  // A new event can reopen a settled thread even when the list metadata didn't change.
  const settled = getNav().settled
  if (settled[thread.id] && (thread.last_seq > settled[thread.id]!.seq || thread.pinned || thread.status === 'running' || thread.status === 'awaiting-approval')) {
    const next = { ...settled }
    delete next[thread.id]
    setNav({ settled: next })
  }
  noteSnoozeWake(thread)
  // A list read in flight may predate this row: replay its position over the
  // snapshot and read once more after it, instead of being put back.
  noteConfirmedThread(thread)
  // An update that changes nothing the lists show keeps the same array: no commit, no layout.
  if (index >= 0 && threadKey(threads[index]!) === threadKey(thread)) return
  if (thread.status === 'archived') {
    if (index >= 0) set({ threads: threads.filter((t, at) => at !== index) })
    return
  }
  const next = index >= 0 ? threads.map((t, at) => (at === index ? thread : t)) : [thread, ...threads]
  set({ threads: next.sort(byRecent) })
}

/** Other surfaces that follow every thread event (agent toasts). */
const eventTaps = new Set<(event: ThreadEvent) => void>()
export function onLiveEvent(listener: (event: ThreadEvent) => void): () => void {
  eventTaps.add(listener)
  return () => eventTaps.delete(listener)
}

/** Koko's compactions of idle threads leave no unread mark: their notice row says it. */
const idleCompactions = new IdleCompactionTurns()

/** Exported for tests: folds one local daemon event into the nav lists and side surfaces. */
export function handleLiveEvent(event: ThreadEvent) {
  const kind = event.kind
  if (kind === 'send_waiting_for_agent_update' || kind === 'send_agent_update_wait_ended') notePendingAgentUpdateWait(event)
  for (const tap of eventTaps) tap(event)
  if ((kind === 'idle_compaction_started' || kind === 'turn_completed' || kind === 'turn_failed') && idleCompactions.silent(event)) return
  // Live progress ordering (#658, #745): a run's first activity raises the
  // thread once and steady ticks keep its place; stopping clears the anchor
  // back to its persisted position. Even anchored chunks advance the replay watermark.
  if (liveProgress.note(null, event)) resortThreads()
  switch (kind) {
    case 'thread_created':
    case 'thread_updated': {
      // Archived threads only change again once unarchived (the daemon keeps a late write archived).
      const at = archived.get(event.thread.id)
      if (event.kind === 'thread_updated' && at !== undefined && event.seq > at && event.thread.status !== 'archived') {
        archived.delete(event.thread.id)
        if (!event.thread.parent_thread_id) scheduleActivity()
      }
      return upsertThread(event.thread)
    }
    case 'thread_archived': {
      archived.set(event.thread_id, event.seq)
      noteConfirmedArchive(event.thread_id)
      // Its busy and needs-attention state clears at once, not on the
      // debounced activity re-read; an unread dot it already had stays
      // until the thread is read.
      if (localActivity[event.thread_id] || localPending[event.thread_id]) {
        const activity = { ...localActivity }
        delete activity[event.thread_id]
        localActivity = activity
        const pending = { ...localPending }
        delete pending[event.thread_id]
        localPending = pending
        publishActivity()
      }
      // The project's Archived row follows the daemon's count.
      scheduleActivity()
      forgetThreadTranscript(event.thread_id)
      forgetOriginChild(event.thread_id)
      const threads = getState().threads
      if (threads.some((t) => t.id === event.thread_id && !t.machineId)) set({ threads: threads.filter((t) => t.id !== event.thread_id || t.machineId) })
      if (getNav().children[event.thread_id]) {
        const children = { ...getNav().children }
        delete children[event.thread_id]
        setNav({ children })
      }
      return
    }
    case 'assistant_message_completed':
    case 'turn_started': {
      // A personal mention in a group thread reminds on its own (#443), apart from unread.
      const state = getState()
      const selectedId = state.selectedMachineId ? null : state.selectedId
      if (selectedId !== event.thread_id) {
        const thread = state.threads.find((t) => t.id === event.thread_id && !t.machineId)
        noteMentionEvent(event, thread, selectedId)
      }
      return
    }
    case 'turn_completed': {
      // A finished turn the reader did not watch (desktop `announce` → "done").
      if (event.stop_reason !== 'completed' || event.quiet) return
      // A late turn end after archiving changes nothing.
      if (archived.has(event.thread_id)) return
      const thread = getState().threads.find((t) => t.id === event.thread_id && !t.machineId)
      if (!thread || thread.parent_thread_id || (getState().selectedId === event.thread_id && !getState().selectedMachineId)) return
      if (!getNav().automaticUnread[event.thread_id]) setNav({ automaticUnread: { ...getNav().automaticUnread, [event.thread_id]: true } })
      return
    }
    // A request raised or answered anywhere (a delegated agent's included) changes which rows say "Needs input".
    case 'async_questions_requested':
    case 'async_questions_answered':
    case 'pal_consultation_completed':
    case 'approval_requested':
    case 'user_input_requested':
    case 'approval_resolved':
      scheduleActivity()
      return
    case 'runtime_task_started':
    case 'runtime_task_updated':
    case 'runtime_task_completed':
      if (event.task.kind === 'agent' && event.kind !== 'runtime_task_updated') void loadChildren(event.thread_id)
      scheduleActivity()
      return
  }
}

const childLoads = new ChildLoads()
/** A thread's subagent and delegated children (`loadSubagents`). Live changes arrive as events. */
function loadChildren(parentId: ThreadId): Promise<void> {
  const client = getClient()
  if (!client) return Promise.resolve()
  return childLoads.run(parentId, () => client
    .call('threads.list', { parent_thread_id: parentId })
    .then((result) => {
      if (getClient() !== client) return
      let changed = false
      const children = { ...getNav().children }
      for (const thread of result.threads) {
        if (!isChildThread(thread) || thread.status === 'archived') continue
        const current = children[thread.id]
        if (current && current.last_seq > thread.last_seq) continue
        if (!current || childKey(current) !== childKey(thread)) changed = true
        children[thread.id] = thread
      }
      if (changed) setNav({ children })
    })
    .catch(() => {}))
}

/** What the machine the user is at reported; `publishActivity` adds the other machines'. */
let localActivity: NavState['activity'] = {}
let localPending: NavState['pending'] = {}
let remote: RemoteLive | undefined
/** This daemon's records of its threads' children on other machines (`remoteDelegations.ts`). */
let delegations: RemoteDelegations | undefined

function applyActivity(summaries: ThreadActivitySummary[] | undefined) {
  const maps = activityMaps(summaries)
  localActivity = maps.activity
  localPending = maps.pending
  // Delegated children are no runtime tasks of their parent: they count in `active_children` (ADE-74), children on
  // other machines included, whose records this daemon keeps.
  for (const summary of summaries ?? []) {
    if (summary.active_agents > 0 || (summary.active_children ?? 0) > 0) void loadChildren(summary.thread_id)
    if ((summary.active_children ?? 0) > 0 && machineHub().machineCount > 1) void delegations?.ensure(summary.thread_id)
  }
  publishActivity()
}

function publishActivity() {
  const activity = remote ? withRemote(localActivity, remote.activity) : localActivity
  const pending = remote ? withRemote(localPending, remote.pending) : localPending
  const current = getNav().activity
  const same =
    Object.keys(activity).length === Object.keys(current).length &&
    Object.entries(activity).every(([id, value]) => current[id] === value)
  if (!same) setNav({ activity })
  if (JSON.stringify(pending) !== JSON.stringify(getNav().pending)) setNav({ pending })
}

let activityTimer: ReturnType<typeof setTimeout> | undefined
function scheduleActivity() {
  clearTimeout(activityTimer)
  activityTimer = setTimeout(() => void refreshActivity(), ACTIVITY_DEBOUNCE_MS)
}

async function refreshActivity() {
  const client = getClient()
  if (!client) return
  try {
    // A daemon with list cursors answers only the changed rows; the merged list notifies `onThreadActivity`.
    if (await refreshListActivity()) return
    const result = await client.call('threads.list', {})
    if (getClient() === client) applyActivity(result.activity)
  } catch {
    // The next runtime task change tries again.
  }
}

/** Re-reads that converge a seeded catalog answer (#478) to the fresh one. */
const providerFollowUp = createProviderFollowUp()

export async function loadProviders(forceRefresh = false) {
  const client = getClient()
  if (!client) return []
  const result = await client.call('providers.list', forceRefresh ? { force_refresh: true } : {})
  if (getClient() === client) {
    setNav({ providers: result.providers, providersLoaded: true })
    followProviderRefresh(providerFollowUp, result.refreshing, () => void loadProviders().catch(() => {}))
  }
  return result.providers
}

/** Ask the daemon for plan limits; `refresh` re-reads every provider now (the card does on open). */
export function askLimits(refresh = false, { allAccounts = false } = {}) {
  // Windows provider probes can open consoles from their own subprocesses.
  if (!refresh && process.platform === 'win32' && !isWindowFocused()) return
  const client = getClient()
  if (!client) return
  void client.call('usage.limits', { cached: true, all_accounts: allAccounts, refresh }).then((result) => { if (getClient() === client) applyLimits(result) }, () => {})
}

// ---- the reader's sidebar preferences, kept across launches per daemon ----

/** The sidebar-preferences file of an environment key (`environmentKey()`), so forgetting an environment can remove it. */
export const prefsFileFor = (key: string) => path.join(
  gpuixConfigDir(),
  `workspace-${createHash('sha1').update(key).digest('hex').slice(0, 12)}.json`,
)
const prefsFile = () => prefsFileFor(environmentKey())

interface Prefs {
  collapsed?: Record<string, boolean>
  projectOrder?: string[]
  machineFilter?: string | null
  filter?: NavState['filter']
  sidebarOpen?: boolean
  unread?: NavState['automaticUnread']
  mentionReminders?: NavState['mentionReminders']
  attentionDismissals?: NavState['attentionDismissals']
  olderOpen?: NavState['olderOpen']
  snoozedOpen?: NavState['snoozedOpen']
  snoozeWokeSeen?: NavState['snoozeWokeSeen']
  sidebarView?: NavState['sidebarView']
  hideEmptyProjects?: boolean
  groupByWorktree?: boolean
  worktreeFolded?: NavState['worktreeFolded']
  activityCollapsed?: NavState['activityCollapsed']
  settled?: NavState['settled']
  palSectionsCollapsed?: NavState['palSectionsCollapsed']
  spaceId?: string
  spaceViews?: NavState['spaceViews']
}

function readPrefs(): Prefs {
  try {
    return JSON.parse(readFileSync(prefsFile(), 'utf8')) as Prefs
  } catch {
    return {}
  }
}

let prefsTimer: ReturnType<typeof setTimeout> | undefined
let lastPrefs = ''
let pendingPrefs: (() => void) | undefined
let stops: (() => void)[] = []
let previousPrefs: Prefs | undefined
function persistPrefs() {
  const prefs: Prefs = {
    collapsed: getState().collapsed,
    projectOrder: getNav().projectOrder,
    machineFilter: getNav().machineFilter,
    filter: getNav().filter,
    sidebarOpen: getState().sidebarOpen,
    unread: getNav().automaticUnread,
    mentionReminders: getNav().mentionReminders,
    attentionDismissals: getNav().attentionDismissals,
    olderOpen: getNav().olderOpen,
    snoozedOpen: getNav().snoozedOpen,
    snoozeWokeSeen: getNav().snoozeWokeSeen,
    sidebarView: getNav().sidebarView,
    hideEmptyProjects: getNav().hideEmptyProjects,
    groupByWorktree: getNav().groupByWorktree,
    worktreeFolded: getNav().worktreeFolded,
    activityCollapsed: getNav().activityCollapsed,
    settled: getNav().settled,
    palSectionsCollapsed: getNav().palSectionsCollapsed,
    spaceId: getNav().spaceId ?? undefined,
    spaceViews: getNav().spaceViews,
  }
  // Activity updates and streaming tokens don't change the persisted workspace.
  if (previousPrefs && (Object.keys(prefs) as (keyof Prefs)[]).every(key => prefs[key] === previousPrefs![key])) return
  previousPrefs = prefs
  const text = JSON.stringify({ ...prefs, activityCollapsed: rememberedActivitySections(prefs.activityCollapsed!) })
  if (text === lastPrefs) return
  lastPrefs = text
  clearTimeout(prefsTimer)
  const target = prefsFile()
  pendingPrefs = () => {
    try {
      mkdirSync(path.dirname(target), { recursive: true })
      const temp = `${target}.${process.pid}.tmp`
      writeFileSync(temp, text)
      renameSync(temp, target)
    } catch {
      // Preferences are a convenience; a read-only home must not break the app.
    }
  }
  prefsTimer = setTimeout(() => { pendingPrefs?.(); pendingPrefs = undefined }, 300)
}

process.on('exit', () => pendingPrefs?.())

let started = false
let owner: ReturnType<typeof getClient> = null
let limitsTimer: ReturnType<typeof setInterval> | undefined
/** Follow a fresh client after a reconnect (`shell/connection.ts`). */
export function restartLive() {
  stopLive()
  startLive()
}

/** Start following the daemon. Called once by the app shell, after `connect()`. */
export function startLive() {
  const client = getClient()
  if (!client) return
  if (started && owner === client) return
  if (started) stopLive()
  owner = client
  started = true

  const prefs = readPrefs()
  lastPrefs = JSON.stringify(prefs)
  set({ collapsed: prefs.collapsed ?? {}, ...(prefs.sidebarOpen === undefined ? {} : { sidebarOpen: prefs.sidebarOpen }) })
  setNav({
    projectOrder: prefs.projectOrder ?? [], machineFilter: prefs.machineFilter ?? null, filter: prefs.filter ?? DEFAULT_FILTER,
    automaticUnread: prefs.unread ?? {}, manualUnread: [], mentionReminders: parseMentionReminders(prefs.mentionReminders), attentionDismissals: prefs.attentionDismissals ?? {}, olderOpen: prefs.olderOpen ?? {}, snoozedOpen: prefs.snoozedOpen ?? {}, snoozeWokeSeen: prefs.snoozeWokeSeen ?? {},
    sidebarView: prefs.sidebarView === 'activity' ? 'activity' : 'projects',
    hideEmptyProjects: prefs.hideEmptyProjects === true,
    groupByWorktree: prefs.groupByWorktree === true,
    worktreeFolded: prefs.worktreeFolded ?? {},
    activityCollapsed: rememberedActivitySections(prefs.activityCollapsed ?? {}), settled: prefs.settled ?? {},
    palSectionsCollapsed: prefs.palSectionsCollapsed ?? {},
    spaceId: prefs.spaceId ?? null, spaceViews: prefs.spaceViews ?? {},
  })
  // State publications stream through the open transcript without changing these; only write prefs when they do.
  let lastCollapsed = getState().collapsed
  let lastSidebarOpen = getState().sidebarOpen
  const persistStatePrefs = () => {
    const state = getState()
    if (state.collapsed === lastCollapsed && state.sidebarOpen === lastSidebarOpen) return
    lastCollapsed = state.collapsed
    lastSidebarOpen = state.sidebarOpen
    persistPrefs()
  }
  stops.push(subscribe(persistStatePrefs), subscribeNav(persistPrefs))
  // A snooze that woke while the app was closed surfaces on the first list read,
  // and later only when the listed threads change, not on stream publications.
  stops.push(followSnoozeWakes({ threads: () => getState().threads, subscribe, noteWake: noteSnoozeWake }))

  const events = client.subscribeEvents({ include_tool_output: false }, (event) => { if (getClient() === client) handleLiveEvent(event) })
  stops.push(() => events.unsubscribe())
  remote = new RemoteLive({
    hub: machineHub(),
    children: remoteChildStore,
    state: getState,
    unread: () => getNav().automaticUnread,
    setUnread: (automaticUnread) => setNav({ automaticUnread }),
    publish: publishActivity,
    onProgress: resortThreads,
    forgetTranscript: (machineId, threadId) => forgetThreadTranscript(threadId, machineId),
    reconcileArchived: (machineId) => {
      try { return reconcileArchivedTranscripts(machineHub().clientFor(machineId), machineId).then(() => true, () => false) }
      catch { return false /* away: a later activity read retries */ }
    },
  })
  remote.start()
  stops.push(() => { remote?.stop(); remote = undefined; localActivity = {}; localPending = {} })
  delegations = new RemoteDelegations(remoteDelegationStore, {
    call: (parentId) => client.call('delegations.remote_list', { parent_thread_id: parentId }),
    onNotification: (method, handler) => client.onNotification(method, handler),
    refreshMachine: (machineId) => void machineHub().refreshMachineLists(machineId),
  })
  delegations.start()
  // Records belong to this daemon: another one (an environment switch) starts from its own.
  stops.push(() => { delegations?.dispose(); delegations = undefined; if (getClient() !== client) remoteDelegationStore.clear() })
  // An open thread of another machine reads its children there, so its sidebar rows and launch cards can open them.
  let opened = ''
  stops.push(subscribe(() => {
    const { selectedId, selectedMachineId } = getState()
    const key = selectedId && selectedMachineId ? `${selectedMachineId}/${selectedId}` : ''
    if (key === opened) return
    opened = key
    if (key) void remote?.loadChildren(selectedMachineId!, selectedId!)
  }))
  // An open thread here reads what its daemon records of its children on other machines.
  let openedHere = ''
  const loadSelectedChildren = () => {
    const { selectedId, selectedMachineId } = getState()
    const id = selectedId && !selectedMachineId ? selectedId : ''
    if (id === openedHere) return
    openedHere = id
    if (id) void loadChildren(id)
    if (id && machineHub().machineCount > 1) void delegations?.ensure(id)
  }
  stops.push(subscribe(loadSelectedChildren))
  loadSelectedChildren()
  // A listed child on another machine that still says it works: its parent's records say whether it really does (its
  // machine may be offline here, its end missed while the app was closed).
  let childrenSeen: NavState['children'] | undefined
  stops.push(subscribeNav(() => {
    const children = getNav().children
    if (children === childrenSeen || !delegations) return
    childrenSeen = children
    for (const child of Object.values(children) as (Thread & { machineId?: string })[]) {
      const info = child.delegation
      if (child.machineId && info?.status === 'running' && !remoteDelegationStore.get(info.task_id)) void delegations.ensure(info.parent_thread_id)
    }
  }))
  stops.push(followSpaces())
  stops.push(followWorkspaceProgress())
  stops.push(followSessionProgress())
  stops.push(startAttentionClock())
  stops.push(client.onNotification(USAGE_LIMITS_CHANGED_NOTIFICATION, (params) => applyLimits(params as UsageLimitsResult)))
  // Manual unread marks are the daemon's (#50): the whole list arrives on
  // every change, and is read again on each open so a missed one heals.
  stops.push(client.onNotification(THREADS_UNREAD_CHANGED_NOTIFICATION, (params) => {
    if (getClient() !== client) return
    const marks = (params as ThreadsUnreadChangedNotification | null)?.marks
    if (Array.isArray(marks)) applyManualMarks(marks)
  }))
  let disabledProviders: string | undefined
  stops.push(client.onNotification('settings.changed', (params) => {
    if (getClient() !== client) return
    const next = (params as { settings?: Settings } | null)?.settings?.disabled_providers?.join(',') ?? ''
    if (next === disabledProviders) return
    disabledProviders = next
    void loadProviders().catch(() => {})
  }))
  stops.push(onThreadActivity(activity => { if (getClient() === client) applyActivity(activity) }))
  // Terminal visibility vote: the daemon pauses terminal polling only while
  // every connected client is hidden, so this window reports its own state
  // and never freezes a phone that is still watching. Sent on open (a fresh
  // connection starts visible on the daemon) and on every change.
  const voteVisibility = (visible: boolean) => {
    if (getClient() !== client || !client.info?.features?.includes(TERMINAL_VISIBILITY_FEATURE)) return
    void client.call('terminals.visibility', { visible }).catch(() => {})
  }
  stops.push(onWindowVisibility(voteVisibility))
  const cursorUpdate = followCursorUpdate({
    status: () => client.call('cursor.status', {}),
    reload: () => { if (getClient() === client) { void loadProviders(true).catch(() => {}); reloadComposerCatalogs() } },
    isVisible: isWindowVisible,
    onVisibility: onWindowVisibility,
  })
  stops.push(cursorUpdate.stop)
  stops.push(subscribeNav(() => cursorUpdate.observe(getNav().providers)))
  const onOpen = () => {
    voteVisibility(isWindowVisible())
    void loadProviders().catch(() => { if (getClient() === client) setNav({ providersLoaded: true }) })
    askLimits()
    void loadSpaces()
    void client.call('daemon.info', {}).then((info) => { if (getClient() === client) setNav({ version: info.version ?? null }) }, () => {})
    void client.call('threads.unread.list', {}).then((marks) => { if (getClient() === client) applyManualMarks(marks) }, () => {})
    // Records that changed while the daemon was away (or before this app started) are read again.
    const { selectedId, selectedMachineId } = getState()
    void delegations?.reread(selectedId && !selectedMachineId ? [selectedId] : [])
  }
  stops.push(client.onStatus((status) => {
    if (status === 'open' && getClient() === client) onOpen()
    // Disconnecting clears the run anchors (#658, #745); replay after
    // reconnect restores the original run times from the events themselves.
    else if (getClient() === client && liveProgress.clearMachine(null)) resortThreads()
  }))
  if (client.status === 'open') onOpen()
  limitsTimer ??= setInterval(() => askLimits(), LIMITS_POLL_MS)
}

/** Keep the open child thread listed even after it settles (`visibleSubagentThreads` selectedId). */
export function ensureChild(id: ThreadId) {
  const thread = getNav().children[id]
  if (thread?.parent_thread_id) void loadChildren(thread.parent_thread_id)
}

function stopLive() {
  for (const stop of stops) stop()
  stops = []
  clearTimeout(prefsTimer); pendingPrefs?.(); pendingPrefs = undefined
  clearTimeout(activityTimer); clearInterval(limitsTimer); limitsTimer = undefined
  previousPrefs = undefined
  started = false; owner = null; lastPrefs = ''; childLoads.clear(); archived.clear(); liveProgress.clearAll()
}
