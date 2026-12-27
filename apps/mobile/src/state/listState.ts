// What the thread lists know beyond `threads.list`: which threads need the reader
// (unread finished turns, dismissed attention, waiting requests) and the delegated
// and subagent children nested under their parents. Rules are the desktop's,
// shared through `threadAttention.ts`, `subagents.ts` and `threadRows.ts`.
import { router } from "expo-router";
import {
  canMarkUnread,
  manualUnreadRecord,
  mergeUnread,
  nextFailedAttentionExpiry,
  ownManualMark,
  pendingOf,
  type AttentionSignals,
  type ThreadPending,
} from "../../../../packages/koko-client/src/threadAttention";
import { isChildThread } from "../../../../packages/koko-client/src/subagents";
import {
  addMentionReminder,
  dismissGroupMentions,
  mentionReminderFromEvent,
  newestMentionAtByGroup,
  settleMentionReminder,
} from "../../../../packages/koko-client/src/mentionReminders";
import { IdleCompactionTurns } from "../../../../packages/koko-client/src/compaction";
import { useSyncExternalStore } from "react";
import { AppState } from "react-native";
import { THREADS_UNREAD_CHANGED_NOTIFICATION, type ManualUnreadMark, type Thread, type ThreadActivitySummary, type ThreadsUnreadChangedNotification } from "./protocol";
import { EMPTY_PREFS, readPrefs, writePrefs, type ListPrefs } from "./prefs";
import { planSnoozeWakes } from "./snoozeWakeModel";
import { showToast } from "../ui/Toast";
import {
  activeEnvironment,
  currentClient,
  getState,
  isThreadOpen,
  onEnvironmentReset,
  onSubscriptionReady,
  onThreadEvent,
  onThreadOpen,
  rpc,
  subscribeApp,
  thisDeviceId,
} from "./runtime";

type ListState = Omit<ListPrefs, "unread"> & {
  /** Finished turns nobody saw, this phone's own marks, kept in prefs. */
  automaticUnread: Record<string, true>;
  /** Every device's manual "mark unread" marks from the daemon (#50). */
  manualUnread: ManualUnreadMark[];
  /** What rows read: automatic plus manual. Derived in `publish`. */
  unread: Record<string, true>;
  pending: Record<string, ThreadPending>;
  /** Delegated and subagent children by id (left out of `threads.list`). */
  children: Record<string, Thread>;
  /** The clock failed-thread attention expiry is judged against; the expiry timer below advances it. */
  attentionNow: number;
};

const emptyState = (): ListState => ({
  ...EMPTY_PREFS,
  automaticUnread: {},
  manualUnread: [],
  unread: {},
  pending: {},
  children: {},
  attentionNow: Date.now(),
});
let state: ListState = emptyState();
let environmentId: string | null = null;
let attachedClient: ReturnType<typeof currentClient> = null;
const listeners = new Set<() => void>();
function publish(patch: Partial<ListState>) {
  const next = { ...patch };
  if (next.automaticUnread !== undefined || next.manualUnread !== undefined)
    next.unread = mergeUnread(next.automaticUnread ?? state.automaticUnread, next.manualUnread ?? state.manualUnread);
  state = { ...state, ...next };
  listeners.forEach((fn) => fn());
  if (environmentId && ("automaticUnread" in patch || "attentionDismissals" in patch || "projectOrder" in patch || "olderOpen" in patch || "mentionReminders" in patch || "snoozeWokeSeen" in patch))
    writePrefs(environmentId, {
      unread: state.automaticUnread,
      attentionDismissals: state.attentionDismissals,
      projectOrder: state.projectOrder,
      olderOpen: state.olderOpen,
      mentionReminders: state.mentionReminders,
      snoozeWokeSeen: state.snoozeWokeSeen,
    });
}
function subscribe(fn: () => void) {
  listeners.add(fn);
  return () => {
    listeners.delete(fn);
  };
}
const read = () => state;
export function useListState() {
  return useSyncExternalStore(subscribe, read, read);
}

/** The signals `threadAttention` reads. */
export function attentionSignals(s: ListState = state): AttentionSignals {
  return { unread: s.unread, manualUnread: manualUnreadRecord(s.manualUnread), attentionDismissals: s.attentionDismissals, pending: s.pending, mentions: newestMentionAtByGroup(s.mentionReminders), now: s.attentionNow };
}

function hydrate() {
  const id = activeEnvironment()?.id ?? null;
  if (id === environmentId) return;
  environmentId = id;
  const prefs = id ? readPrefs(id) : EMPTY_PREFS;
  state = {
    ...emptyState(),
    ...prefs,
    automaticUnread: prefs.unread,
    unread: mergeUnread(prefs.unread, []),
  };
  listeners.forEach((fn) => fn());
  noteSnoozeWakes(getState().threads);
  void loadManualUnread();
}

// ---- snooze deadline wakes: resurface as unread, one toast per snooze (#47) ----

/** Scan the listed threads for deadline wakes this phone has not reminded about. */
function noteSnoozeWakes(threads: readonly Thread[]) {
  // Before hydrate the seen markers are not loaded: reminding now would
  // repeat a wake a restart already showed, and the marker would be lost.
  if (!environmentId) return;
  const plan = planSnoozeWakes(threads, state.snoozeWokeSeen, isThreadOpen);
  if (!plan) return;
  const automaticUnread = { ...state.automaticUnread };
  for (const wake of plan.wakes) if (!wake.open) automaticUnread[wake.thread.id] = true;
  publish({ snoozeWokeSeen: plan.seen, automaticUnread });
  for (const wake of plan.wakes) {
    if (wake.open) continue;
    const id = wake.thread.id;
    showToast(`Snooze ended: ${wake.thread.title || "Untitled"}`, {
      title: "Open",
      onPress: () => router.push({ pathname: "/thread/[id]", params: { id } }),
    }, 8000);
  }
}

onEnvironmentReset(() => {
  environmentId = null;
  attachedClient = null;
  state = emptyState();
  listeners.forEach((fn) => fn());
});
onSubscriptionReady(hydrate);

// ---- unread: a turn that completes while its thread isn't on screen ----

// Koko's compactions of idle threads leave no unread mark: their notice row says it.
const idleCompactions = new IdleCompactionTurns();

onThreadEvent((event) => {
  if (idleCompactions.silent(event)) return;
  switch (event.kind) {
    case "assistant_message_completed":
    case "turn_started": {
      // A personal mention in a group thread reminds on its own (#443), apart from unread.
      if (isThreadOpen(event.thread_id)) return;
      const thread = getState().threads.find((t) => t.id === event.thread_id);
      const reminder = mentionReminderFromEvent(event, thread);
      if (!reminder) return;
      const next = addMentionReminder(state.mentionReminders, reminder);
      if (next !== state.mentionReminders) publish({ mentionReminders: next });
      return;
    }
    case "turn_completed": {
      if (event.stop_reason !== "completed" || event.quiet || isThreadOpen(event.thread_id)) return;
      const thread = getState().threads.find((t) => t.id === event.thread_id);
      // A late turn end after archiving changes nothing: no unread dot
      // brings the thread back into the activity lists.
      if (!thread || thread.status === "archived" || thread.parent_thread_id || state.automaticUnread[event.thread_id]) return;
      publish({ automaticUnread: { ...state.automaticUnread, [event.thread_id]: true } });
      return;
    }
    case "thread_created":
    case "thread_updated":
      if (isChildThread(event.thread)) upsertChild(event.thread);
      return;
    case "thread_archived": {
      // Its needs-attention state clears at once, before the next activity
      // re-read; an unread dot it already had stays until it is read.
      const patch: Partial<ListState> = {};
      if (state.children[event.thread_id]) {
        const children = { ...state.children };
        delete children[event.thread_id];
        patch.children = children;
      }
      if (state.pending[event.thread_id]) {
        const pending = { ...state.pending };
        delete pending[event.thread_id];
        patch.pending = pending;
      }
      if (Object.keys(patch).length) publish(patch);
      return;
    }
    case "runtime_task_started":
      if (event.task.kind === "agent") void loadChildren(event.thread_id);
      return;
  }
});

// ---- manual unread: the daemon's per-device marks (#50) ----

/** Read the daemon's manual marks and follow their changes on this connection. */
async function loadManualUnread() {
  const client = currentClient();
  if (!client) return;
  if (attachedClient !== client) {
    attachedClient = client;
    client.onNotification(THREADS_UNREAD_CHANGED_NOTIFICATION, (params) => {
      if (currentClient() !== client) return;
      const marks = (params as ThreadsUnreadChangedNotification | null)?.marks;
      if (Array.isArray(marks)) publish({ manualUnread: marks });
    });
  }
  try {
    const marks = await client.call("threads.unread.list", {});
    if (currentClient() === client) publish({ manualUnread: marks });
  } catch {
    // An older daemon has no manual marks; local unread still works.
  }
}
onSubscriptionReady(() => void loadManualUnread());

/** Fold a daemon answer in for one thread; other threads' marks stand. */
function applyManualMarks(marks: readonly ManualUnreadMark[], threadId: string) {
  publish({
    manualUnread: [
      ...state.manualUnread.filter((mark) => mark.thread_id !== threadId),
      ...marks.filter((mark) => mark.thread_id === threadId),
    ],
  });
}

const unsupported = (error: unknown) =>
  !!error && typeof error === "object" && "code" in error && (error as { code?: unknown }).code === -32601;

onThreadOpen((id) => {
  // The read receipt: finished-unseen clears here, this phone's manual
  // mark clears on the daemon only with the token it carried at open, so
  // a newer mark or another device's stands.
  if (state.automaticUnread[id]) {
    const automaticUnread = { ...state.automaticUnread };
    delete automaticUnread[id];
    publish({ automaticUnread });
  }
  const own = ownManualMark(state.manualUnread, id, thisDeviceId());
  if (!own) return;
  void rpc("threads.unread.set", { thread_id: id, device_id: thisDeviceId(), unread: false, token: own.token })
    .then((marks) => applyManualMarks(marks, id))
    .catch(() => {});
});

/** Wave every thread that asks for attention off (until something new happens on it). */
export function dismissAttention(threads: readonly Thread[]) {
  const attentionDismissals = { ...state.attentionDismissals };
  const automaticUnread = { ...state.automaticUnread };
  for (const thread of threads) {
    attentionDismissals[thread.id] = thread.last_seq;
    delete automaticUnread[thread.id];
  }
  publish({ automaticUnread, attentionDismissals });
  for (const thread of threads) clearOwnManualMark(thread.id);
}

function clearOwnManualMark(id: string) {
  const own = ownManualMark(state.manualUnread, id, thisDeviceId());
  if (!own) return;
  void rpc("threads.unread.set", { thread_id: id, device_id: thisDeviceId(), unread: false, token: own.token })
    .then((marks) => applyManualMarks(marks, id))
    .catch(() => {});
}

/** Flag a thread for a second look; hidden while it waits or errored. */
export function markUnread(id: string) {
  const thread = getState().threads.find((t) => t.id === id);
  if (thread && !canMarkUnread(thread, { pending: state.pending })) return;
  void rpc("threads.unread.set", { thread_id: id, device_id: thisDeviceId(), unread: true })
    .then((marks) => applyManualMarks(marks, id))
    .catch((error) => {
      // An older daemon keeps the old local mark.
      if (unsupported(error)) publish({ automaticUnread: { ...state.automaticUnread, [id]: true } });
    });
}
/**
 * The daemon refused a stale archive (#1085): activity landed that this
 * phone never saw, and its turn-completed event may never have arrived
 * here, so the row reads unread until the thread is opened. A thread on
 * screen, a child thread and an already-unread row are left as they are.
 */
export function noteUnseenActivity(id: string) {
  if (isThreadOpen(id) || state.automaticUnread[id]) return;
  const thread = getState().threads.find((t) => t.id === id);
  if (thread?.parent_thread_id || thread?.status === "archived") return;
  publish({ automaticUnread: { ...state.automaticUnread, [id]: true } });
}
export function markRead(id: string) {
  if (state.automaticUnread[id]) {
    const automaticUnread = { ...state.automaticUnread };
    delete automaticUnread[id];
    publish({ automaticUnread });
  }
  clearOwnManualMark(id);
}

// ---- waiting requests and children, from `threads.list` activity ----

let lastActivity: ThreadActivitySummary[] | null = null;
subscribeApp(() => {
  const activity = getState().activity;
  if (activity === lastActivity) return;
  lastActivity = activity;
  const pending: Record<string, ThreadPending> = {};
  for (const summary of activity) {
    const waiting = pendingOf(summary);
    if (waiting) pending[summary.thread_id] = waiting;
    // Delegated children are not runtime tasks of their parent: they count in `active_children`.
    if (summary.active_agents > 0 || (summary.active_children ?? 0) > 0) void loadChildren(summary.thread_id);
  }
  if (JSON.stringify(pending) !== JSON.stringify(state.pending)) publish({ pending });
});

// ---- failed-attention expiry: wake at the next bound so markers clear in open lists ----

let expiryTimer: ReturnType<typeof setTimeout> | undefined;
let expiryArmedFor: number | null = null;

function armAttentionExpiry() {
  const at = nextFailedAttentionExpiry(getState().threads, attentionSignals());
  // Passed while timers slept (a backgrounded app): advance now; the publish re-arms.
  if (at !== null && at <= Date.now()) {
    publish({ attentionNow: Date.now() });
    return;
  }
  if (at === expiryArmedFor) return;
  if (expiryTimer !== undefined) clearTimeout(expiryTimer);
  expiryTimer = undefined;
  expiryArmedFor = at;
  if (at === null) return;
  expiryTimer = setTimeout(() => {
    expiryTimer = undefined;
    expiryArmedFor = null;
    publish({ attentionNow: Date.now() });
  }, Math.max(0, at - Date.now()));
}

let lastThreads: readonly Thread[] | null = null;
subscribeApp(() => {
  const threads = getState().threads;
  if (threads === lastThreads) return;
  lastThreads = threads;
  armAttentionExpiry();
  noteSnoozeWakes(threads);
});
subscribe(armAttentionExpiry);
// Timers sleep in the background; coming back re-judges expiry at once.
AppState.addEventListener("change", (next) => {
  if (next === "active") publish({ attentionNow: Date.now() });
});

function upsertChild(thread: Thread) {
  const current = state.children[thread.id];
  if (thread.status === "archived") {
    if (!current) return;
    const children = { ...state.children };
    delete children[thread.id];
    publish({ children });
    return;
  }
  if (current && current.last_seq > thread.last_seq) return;
  publish({ children: { ...state.children, [thread.id]: thread } });
}

const childLoads = new Map<string, Promise<void>>();
/** A parent's subagent and delegated children. Live changes then arrive as events. */
function loadChildren(parentId: string): Promise<void> {
  const existing = childLoads.get(parentId);
  if (existing) return existing;
  const client = currentClient();
  if (!client) return Promise.resolve();
  const request = client
    .call("threads.list", { parent_thread_id: parentId })
    .then((result) => {
      if (currentClient() !== client) return;
      const children = { ...state.children };
      let changed = false;
      for (const thread of result.threads) {
        if (!isChildThread(thread) || thread.status === "archived") continue;
        const current = children[thread.id];
        if (current && current.last_seq >= thread.last_seq) continue;
        children[thread.id] = thread;
        changed = true;
      }
      if (changed) publish({ children });
    })
    .catch(() => {})
    .finally(() => childLoads.delete(parentId));
  childLoads.set(parentId, request);
  return request;
}

// ---- project order (P2-14) ----

export function setProjectOrder(projectOrder: string[]) {
  publish({ projectOrder });
}

// ---- a project's Older group: folded unless the reader opened it (kept across launches) ----

export function setOlderOpen(projectId: string, open: boolean) {
  if (!!state.olderOpen[projectId] === open) return;
  const olderOpen = { ...state.olderOpen };
  if (open) olderOpen[projectId] = true;
  else delete olderOpen[projectId];
  publish({ olderOpen });
}

/** Settle one mention reminder (viewed by jumping to it, or dismissed). Exactly once. */
export function settleMention(id: string) {
  const next = settleMentionReminder(state.mentionReminders, id);
  if (next !== state.mentionReminders) publish({ mentionReminders: next });
}

/** Dismiss every mention reminder of one group thread; other groups keep theirs. */
export function dismissGroupMentionReminders(groupId: string) {
  const next = dismissGroupMentions(state.mentionReminders, groupId);
  if (next !== state.mentionReminders) publish({ mentionReminders: next });
}
