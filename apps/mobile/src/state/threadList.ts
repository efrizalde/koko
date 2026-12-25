// The thread lists' rules, shared by the phone Threads screen and the iPad
// sidebar: which threads show (space, scope, agent, search, archived), in what
// order, which children nest under them, and how projects are ordered. Pure, so
// it runs in tests; callers pass what "working" means (runtime activity).
import { nestedThreadRows } from "../../../../packages/koko-client/src/threadRows.ts";
import { foldSearchText, matchSearchText, prepareSearchQuery, prepareSearchText } from "../../../../packages/koko-client/src/searchText.ts";
import { isChildThread, visibleSubagentThreads } from "../../../../packages/koko-client/src/subagents.ts";
import { inSpace } from "../../../../packages/koko-client/src/spaces.ts";
import { splitOlder } from "../../../../packages/koko-client/src/older.ts";
import { attentionKind, type AttentionSignals } from "../../../../packages/koko-client/src/threadAttention.ts";
import { compareSnoozed, isSnoozed } from "../../../../packages/koko-client/src/snooze.ts";
import { reconcileRestoredPlaces, restoredSortTime } from "./restoredPlace.ts";
import { isSideChat } from "./sideChatModel.ts";
import { effectiveUpdatedAt, type LiveProgressOf } from "../../../../packages/koko-client/src/liveProgress.ts";
import {
  isFreeChatProject,
  providerDisplayName,
  type Project,
  type ProviderKind,
  type SpaceId,
  type Thread,
  type ThreadActivitySummary,
} from "../../../../packages/koko-client/src/types.ts";

export type ThreadScope = "all" | "working" | "pinned";
export const THREAD_SCOPES: readonly { value: ThreadScope; label: string }[] = [
  { value: "all", label: "All" },
  { value: "working", label: "Working" },
  { value: "pinned", label: "Pinned" },
];

export type ThreadFilter = {
  scope: ThreadScope;
  /** Show archived threads instead of the live ones. */
  archived: boolean;
  agent: ProviderKind | null;
  /** Show only threads carrying this tag (#307), matched with case and accents folded. */
  tag: string | null;
  query: string;
};
export const DEFAULT_FILTER: ThreadFilter = { scope: "all", archived: false, agent: null, tag: null, query: "" };

/** Anything narrows the list (search excluded): children then stay flat under their parent only. */
export const isFiltering = (filter: ThreadFilter) =>
  filter.scope !== "all" || filter.archived || filter.agent !== null || filter.tag !== null || filter.query.trim() !== "";

// Recent order reads the run's first-activity anchor while a thread runs
// (#658, #745), and a thread restored by the archive Undo sorts by its
// pre-archive place (#710): the effective time is the restored place, raised
// to the run anchor if running.
const effectiveSortAt = (thread: Thread, progressOf?: LiveProgressOf) =>
  effectiveUpdatedAt({ ...thread, updated_at: restoredSortTime(thread) }, progressOf);
export const byRecentRestoredLive =
  (progressOf?: LiveProgressOf) =>
  (a: Thread, b: Thread) =>
    effectiveSortAt(b, progressOf) - effectiveSortAt(a, progressOf) ||
    restoredSortTime(b).localeCompare(restoredSortTime(a));
const byPinnedThenRecent = (progressOf?: LiveProgressOf) => {
  const recent = byRecentRestoredLive(progressOf);
  return (a: Thread, b: Thread) => Number(b.pinned) - Number(a.pinned) || recent(a, b);
};

/** Top-level threads that pass the filter, pinned first then most recent. */
export function filterThreads({
  threads,
  projects,
  spaceId,
  filter,
  isWorking,
  progressOf,
  hidden,
}: {
  threads: readonly Thread[];
  projects: readonly Project[];
  spaceId: SpaceId | null;
  filter: ThreadFilter;
  isWorking: (thread: Thread) => boolean;
  /** Run anchor times (#658, #745); absent, ordering is the persisted times. */
  progressOf?: LiveProgressOf;
  /** Threads listed elsewhere: a Pal's conversations show under the Pal (#248). */
  hidden?: ReadonlySet<string>;
}): Thread[] {
  reconcileRestoredPlaces(threads);
  const query = prepareSearchQuery(filter.query);
  const exactById = new Map<string, boolean>();
  return threads
    .filter((t) => {
      if (isChildThread(t)) return false;
      // Side chats live beside their parent, not in the main list (#51);
      // a closed one stays findable under Archived.
      if (!filter.archived && isSideChat(t)) return false;
      if (hidden?.has(t.id)) return false;
      if (filter.archived ? t.status !== "archived" : t.status === "archived") return false;
      if (!inSpace(t.project_id, projects, spaceId)) return false;
      if (filter.agent && t.provider.kind !== filter.agent) return false;
      if (filter.scope === "pinned" && !t.pinned) return false;
      if (filter.scope === "working" && !isWorking(t)) return false;
      if (filter.tag && !(t.tags ?? []).some((tag) => foldSearchText(tag) === foldSearchText(filter.tag!))) return false;
      if (!query.folded) return true;
      const project = projects.find((p) => p.id === t.project_id)?.name ?? "";
      const match = matchSearchText(
        prepareSearchText(`${t.title} ${project} ${providerDisplayName(t.provider.kind) ?? ""} ${(t.tags ?? []).join(" ")}`),
        query,
      );
      if (!match) return false;
      exactById.set(t.id, match.exact);
      return true;
    })
    // Exact-accent matches first; within a tier the pinned/recent order is
    // unchanged, so plain ASCII searches keep their previous order.
    .sort((a, b) => Number(exactById.get(b.id) ?? true) - Number(exactById.get(a.id) ?? true) || byPinnedThenRecent(progressOf)(a, b));
}

export type ThreadRow = {
  thread: Thread;
  depth: number;
  childCount: number;
  open: boolean;
  /** A delegated or subagent child (read from its parent's lineage). */
  child: boolean;
};

/**
 * Rows with children nested under their parents (`nestedThreadRows`): helper
 * threads always, delegated and subagent children while they work or just
 * settled (`visibleSubagentThreads`). A parent with working children starts open.
 * Children of threads that aren't shown never surface on their own.
 */
export function threadRows(
  top: readonly Thread[],
  children: readonly Thread[],
  expanded: Readonly<Record<string, boolean>>,
  options: { now: number; activeId?: string; dismissed?: ReadonlySet<string> },
): ThreadRow[] {
  const shown = new Set(top.map((t) => t.id));
  const visible = visibleSubagentThreads(children, {
    selectedId: options.activeId,
    dismissed: options.dismissed ?? new Set(),
    now: options.now,
  });
  // Keep only children whose chain reaches a shown thread.
  const byId = new Map<string, Thread>([...top, ...visible].map((t) => [t.id, t]));
  const reaches = (thread: Thread) => {
    const seen = new Set<string>();
    let parent = thread.parent_thread_id;
    while (parent && !seen.has(parent)) {
      if (shown.has(parent)) return true;
      seen.add(parent);
      parent = byId.get(parent)?.parent_thread_id;
    }
    return false;
  };
  const kept = visible.filter(reaches);
  const withChildren = new Set(kept.map((t) => t.parent_thread_id));
  return nestedThreadRows([...top, ...kept], expanded, options.activeId, (t) => withChildren.has(t.id)).map(
    (row) => ({ ...row, child: isChildThread(row.thread) }),
  );
}

/** Agents to filter by: those with threads here, plus the chosen one, by name. */
export function threadAgents(threads: readonly Thread[], chosen: ProviderKind | null): ProviderKind[] {
  const kinds = new Set<ProviderKind>();
  for (const t of threads) if (!isChildThread(t)) kinds.add(t.provider.kind);
  if (chosen) kinds.add(chosen);
  const name = (kind: ProviderKind) => providerDisplayName(kind) ?? kind;
  return [...kinds].sort((a, b) => name(a).localeCompare(name(b)));
}

/** Projects in the reader's order; the rest follow, most recently active first. */
export function orderProjects<P extends { id: string; name: string }>(
  projects: readonly P[],
  order: readonly string[],
  recent: Readonly<Record<string, string>> = {},
): P[] {
  const rank = new Map(order.map((id, index) => [id, index]));
  return [...projects].sort((a, b) => {
    const ra = rank.get(a.id);
    const rb = rank.get(b.id);
    if (ra !== undefined && rb !== undefined) return ra - rb;
    if (ra !== undefined) return -1;
    if (rb !== undefined) return 1;
    return (recent[b.id] ?? "").localeCompare(recent[a.id] ?? "") || a.name.localeCompare(b.name);
  });
}

/** Move a project one place up or down; returns the full new order. */
export function moveInOrder(ids: readonly string[], id: string, offset: -1 | 1): string[] {
  const next = [...ids];
  const from = next.indexOf(id);
  const to = from + offset;
  if (from < 0 || to < 0 || to >= next.length) return next;
  next.splice(to, 0, ...next.splice(from, 1));
  return next;
}

export type ProjectGroup = { projectId: string; name: string; threads: Thread[] };

/** Threads grouped by project in project order; free chats last. */
export function groupByProject(
  threads: readonly Thread[],
  projects: readonly Project[],
  order: readonly string[],
  progressOf?: LiveProgressOf,
): ProjectGroup[] {
  const byProject = new Map<string, Thread[]>();
  const recent: Record<string, string> = {};
  for (const t of threads) {
    const list = byProject.get(t.project_id) ?? [];
    list.push(t);
    byProject.set(t.project_id, list);
    // A project is as recent as its threads' effective sort times (#658, #710).
    const at = new Date(effectiveSortAt(t, progressOf)).toISOString();
    if ((recent[t.project_id] ?? "") < at) recent[t.project_id] = at;
  }
  const known = projects.filter((p) => byProject.has(p.id) && !isFreeChatProject(p.id));
  const groups: ProjectGroup[] = orderProjects(known, order, recent).map((p) => ({
    projectId: p.id,
    name: p.name,
    threads: byProject.get(p.id)!,
  }));
  // Threads of projects this phone hasn't loaded yet still show.
  for (const [projectId, list] of byProject)
    if (!isFreeChatProject(projectId) && !known.some((p) => p.id === projectId))
      groups.push({ projectId, name: "Project", threads: list });
  const free = [...byProject.entries()].find(([id]) => isFreeChatProject(id));
  if (free) groups.push({ projectId: free[0], name: "Free chats", threads: free[1] });
  return groups;
}

/**
 * A project section's threads: the main list, then its Older group (`splitOlder`). A filter or search lists every
 * match in the main list, so none hides behind the fold.
 */
export function projectSection<T extends Thread>(
  threads: readonly T[],
  filtering: boolean,
  signals: AttentionSignals,
): { recent: T[]; older: T[] } {
  return filtering ? { recent: [...threads], older: [] } : splitOlder(threads, signals);
}

/** Threads a project section shows before "Show more". */
export const SECTION_FIRST_PAGE = 10;
/** Threads each "Show more" tap adds. */
export const SECTION_PAGE = 20;
/** The most rows a filtered section mounts at once (matches still show, in pages). */
export const FILTERED_FIRST_PAGE = 30;

/**
 * How many of a section's threads show: the first page, plus one page per
 * "Show more" tap (`pages`), never more than exist. The rest is `remaining`.
 */
export function sectionWindow(total: number, pages: number, first = SECTION_FIRST_PAGE) {
  const shown = Math.min(total, first + Math.max(0, pages) * SECTION_PAGE);
  return { shown, remaining: total - shown };
}

/** What an empty filtered list says. */
export function emptyText(filter: ThreadFilter, agentName?: string): { title: string; detail: string } {
  const agent = agentName ? `${agentName} ` : "";
  if (filter.query.trim())
    return { title: `No threads match “${filter.query.trim()}”`, detail: "Try another search." };
  if (filter.tag) return { title: `No threads tagged ${filter.tag}`, detail: "Tag a thread from its menu to find it here." };
  if (filter.archived) return { title: `No archived ${agent}threads`, detail: "Threads you archive show up here." };
  if (filter.scope === "working") return { title: `No ${agent}threads are working`, detail: "Running agents show up here." };
  if (filter.scope === "pinned") return { title: `No pinned ${agent}threads`, detail: "Pin a thread to keep it at the top." };
  if (agent) return { title: `No ${agent}threads`, detail: "Choose another agent or show all agents." };
  return { title: "No threads yet", detail: "Start a conversation and it shows up here." };
}

/**
 * Which triage bucket a thread is in (#436). Pinning never changes the bucket;
 * it only decides the shelf of an otherwise-recent thread (`threadShelves`).
 * `approval`/`input` split a blocked thread by what waits: its own request
 * first, then a delegated agent's; an older daemon without kinds reads as an
 * approval, matching the row badge's "Pending".
 */
export type ThreadBucket = "approval" | "input" | "failed" | "review" | "running" | "recent";

/** Lower is more urgent: approval, input, failed, done-unseen. */
export const BUCKET_RANK: Record<ThreadBucket, number> = {
  approval: 0,
  input: 1,
  failed: 2,
  review: 3,
  running: 4,
  recent: 5,
};

/** The status word a bucket carries in rows and accessibility labels; null for a settled thread. */
export function bucketWord(bucket: ThreadBucket): string | null {
  switch (bucket) {
    case "approval":
      return "Needs approval";
    case "input":
      return "Needs input";
    case "failed":
      return "Failed";
    case "review":
      return "To review";
    case "running":
      return "Running";
    case "recent":
      return null;
  }
}

/**
 * A top-level live thread's bucket, from the attention signals the phone
 * really has plus whether it is working. Blocked and failed outrank running:
 * a thread waiting on the reader is never merely "working", even while its
 * processes still run.
 */
export function threadBucket(
  thread: Thread,
  signals: AttentionSignals,
  isWorking: (thread: Thread) => boolean,
): ThreadBucket {
  const kind = attentionKind(thread, signals);
  if (kind === "blocked") {
    const pending = signals.pending?.[thread.id];
    return (pending?.own ?? pending?.child) === "question" ? "input" : "approval";
  }
  if (kind === "failed") return "failed";
  if (kind === "done") return "review";
  return isWorking(thread) ? "running" : "recent";
}

export type ThreadShelves = {
  /** Pinned threads with nothing else claiming them, most recent first. */
  pinned: Thread[];
  /** Running threads, most recent first. Never folded or paged away. */
  running: Thread[];
  /** Approval, input, failed, then done-unseen; urgency first, then most recent. Never folded. */
  needsYou: Thread[];
  /** Everything else, in the caller's order: the project sections page it with "Show more". */
  recent: Thread[];
  /** Snoozed threads (#47), soonest wake first; out of every count until they wake. */
  snoozed: Thread[];
  /** Overview counts, counted from the same buckets so home and the shelves agree. */
  counts: { running: number; needsYou: number; review: number };
  /** The most recently updated approval/input/failed thread, for Home to name; null when none waits. */
  newestNeedsYou: Thread | null;
};

/**
 * The inbox shelves shared by the phone list, the tablet sidebar, and Home's
 * overview. A thread sits on exactly one shelf: needs-you and running claim a
 * pinned thread before the Pinned shelf does, so no fold or page can hide a
 * thread that is working or waiting, and every shelf's size is its count.
 */
export function threadShelves(
  threads: readonly Thread[],
  signals: AttentionSignals,
  isWorking: (thread: Thread) => boolean,
  progressOf?: LiveProgressOf,
): ThreadShelves {
  reconcileRestoredPlaces(threads);
  const byRecent = byRecentRestoredLive(progressOf);
  const pinned: Thread[] = [];
  const running: Thread[] = [];
  const needs: { thread: Thread; bucket: ThreadBucket; mentionAt?: string }[] = [];
  const recent: Thread[] = [];
  const snoozed: Thread[] = [];
  for (const thread of threads) {
    // A snoozed thread sits on its own shelf even while it keeps working; a
    // blocked one stays in Needs you, since it wakes for the request. A group
    // holding an unseen personal mention wakes the same way (#443): it leads
    // Needs you and no fold may bury it until the mention is seen or dismissed.
    const mentionAt = signals.mentions?.[thread.id];
    if (isSnoozed(thread, signals.now ?? Date.now()) && attentionKind(thread, signals) !== "blocked" && !mentionAt) {
      snoozed.push(thread);
      continue;
    }
    const bucket = threadBucket(thread, signals, isWorking);
    if (bucket === "running") running.push(thread);
    else if (mentionAt) needs.push({ thread, bucket, mentionAt });
    else if (bucket === "recent") (thread.pinned ? pinned : recent).push(thread);
    else needs.push({ thread, bucket });
  }
  pinned.sort(byRecent);
  snoozed.sort(compareSnoozed);
  running.sort(byRecent);
  // Unseen mentions first, newest mention first; then urgency, then recency.
  needs.sort(
    (a, b) =>
      Number(!!b.mentionAt) - Number(!!a.mentionAt) ||
      (b.mentionAt ?? "").localeCompare(a.mentionAt ?? "") ||
      BUCKET_RANK[a.bucket] - BUCKET_RANK[b.bucket] ||
      byRecent(a.thread, b.thread),
  );
  const waiting = needs.filter((n) => n.bucket !== "review" || n.mentionAt);
  return {
    pinned,
    running,
    needsYou: needs.map((n) => n.thread),
    recent,
    snoozed,
    counts: {
      running: running.length,
      needsYou: waiting.length,
      review: needs.length - waiting.length,
    },
    newestNeedsYou: waiting.length ? [...waiting].sort((a, b) => byRecent(a.thread, b.thread))[0]!.thread : null,
  };
}

/**
 * Home's live activity line from the activity summaries the phone holds:
 * "2 agents · 1 process". A kind with none is omitted, and the whole line is
 * null when nothing is live, so an unsupported or idle stat never shows a
 * made-up zero.
 */
export function activityLine(activity: readonly ThreadActivitySummary[]): string | null {
  let agents = 0;
  let processes = 0;
  let monitors = 0;
  for (const summary of activity) {
    agents += summary.active_agents;
    processes += summary.active_processes;
    monitors += summary.active_monitors;
  }
  const parts = [
    agents ? `${agents} ${agents === 1 ? "agent" : "agents"}` : "",
    processes ? `${processes} ${processes === 1 ? "process" : "processes"}` : "",
    monitors ? `${monitors} ${monitors === 1 ? "monitor" : "monitors"}` : "",
  ].filter(Boolean);
  return parts.length ? parts.join(" · ") : null;
}

/**
 * "Compare 1 of 3" for each live run of a model comparison (#42), oldest
 * first. Runs of one prompt share a title, so the list row needs this to tell
 * them apart before one is opened. Archiving a run drops it from the set and
 * renumbers the rest; a lone remaining run and ordinary threads get no label.
 */
export function comparisonLabels(threads: readonly Thread[]): Map<string, string> {
  const groups = new Map<string, Thread[]>();
  for (const thread of threads) {
    if (!thread.comparison_group_id || thread.status === "archived" || thread.inbound) continue;
    const group = groups.get(thread.comparison_group_id) ?? [];
    group.push(thread);
    groups.set(thread.comparison_group_id, group);
  }
  const labels = new Map<string, string>();
  for (const group of groups.values()) {
    if (group.length < 2) continue;
    group.sort((a, b) => a.created_at.localeCompare(b.created_at) || a.id.localeCompare(b.id));
    group.forEach((thread, index) => labels.set(thread.id, `Compare ${index + 1} of ${group.length}`));
  }
  return labels;
}

/** "Now", "5m", "3h", "2d", "4w". */
export function relativeTime(at: string, now = Date.now()) {
  const minutes = Math.max(0, (now - Date.parse(at)) / 60000);
  if (minutes < 1) return "Now";
  if (minutes < 60) return `${Math.floor(minutes)}m`;
  if (minutes < 1440) return `${Math.floor(minutes / 60)}h`;
  if (minutes < 10080) return `${Math.floor(minutes / 1440)}d`;
  return `${Math.floor(minutes / 10080)}w`;
}
