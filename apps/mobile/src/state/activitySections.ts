// Cross-project Activity classification over the state the phone holds.
// Mirrors the desktop Activity rules (`apps/gpuix/src/sidebar/activity.ts`):
// Pinned, Active, Working, Snoozed, Settled; blocked and pending work stays
// Active; visible working children make their parent Working; mentions wake
// groups out of Snoozed/Settled and lead Active. Pure and framework-free so it
// runs in tests and only recomputes when its inputs change.
import { isChildWorking } from "../../../../packages/koko-client/src/delegations.ts";
import { inOlder } from "../../../../packages/koko-client/src/older.ts";
import { compareSnoozed, isSnoozed } from "../../../../packages/koko-client/src/snooze.ts";
import { isChildThread, visibleSubagentThreads } from "../../../../packages/koko-client/src/subagents.ts";
import { nestedThreadRows } from "../../../../packages/koko-client/src/threadRows.ts";
import { pendingOf, type AttentionSignals, type ThreadPending } from "../../../../packages/koko-client/src/threadAttention.ts";
import {
  isFreeChatProject,
  type MachineId,
  type Project,
  type SpaceId,
  type Thread,
  type ThreadActivitySummary,
} from "../../../../packages/koko-client/src/types.ts";

export type ActivitySection = "pinned" | "active" | "working" | "snoozed" | "settled";
export const ACTIVITY_SECTIONS: readonly ActivitySection[] = ["pinned", "active", "working", "snoozed", "settled"];

export type ActivityProject = Pick<Project, "id" | "name" | "space_id">;
/** A thread plus the machine it lives on (merged views rewrite display copies). */
export type ActivityThread = Thread & { machineId?: MachineId; ownProjectName?: string };
/** `lists.activity` summary; a caller may tag a summary with its machine. */
export type ActivitySummary = ThreadActivitySummary & { machineId?: MachineId };

/** Row shape consumed by the thread list (`ThreadListRow` in features/ThreadRows). */
export interface ActivityRow {
  thread: ActivityThread;
  depth: number;
  childCount: number;
  open: boolean;
  child: boolean;
}

export interface ActivityEntry {
  section: ActivitySection;
  thread: ActivityThread;
  /** Root row followed by visible nested child rows (respecting `expanded`). */
  rows: ActivityRow[];
  /** Every visible descendant, regardless of fold (`childCount === children.length`). */
  children: readonly ActivityThread[];
  childCount: number;
  /** A visible child is still working or waiting. */
  busy: boolean;
  settle?: "settle" | "reopen";
  project: ActivityProject | null;
  projectName: string;
  machineId?: MachineId;
  mentionAt?: string;
}

export interface ActivityOmittedGroup {
  projectId: string;
  projectName: string;
  count: number;
}

export interface ActivitySectionState {
  entries: ActivityEntry[];
  /** Top-level entries plus omitted settled threads (`entries.length + omitted`). */
  count: number;
  /** Settled threads the daemon left out of the loaded list (Settled only). */
  omitted: number;
  omittedByProject: ActivityOmittedGroup[];
  open: boolean;
}

export interface ActivitySectionsResult {
  sections: Record<ActivitySection, ActivitySectionState>;
  /** Sum of every section's display count. */
  total: number;
}

/** Home ranks live work first while the section model retains its own ordering. */
export function homeActivityOrder(
  sections: ActivitySectionsResult["sections"],
  filter: ActivitySection | "all",
): ActivityEntry[] {
  const entries = filter === "all"
    ? ACTIVITY_SECTIONS.flatMap(key => sections[key].entries)
    : sections[filter].entries;
  // Parse each timestamp once, including child activity visible on a parent card.
  return entries.map(entry => {
    let time = Math.max(Date.parse(entry.thread.updated_at) || 0, Date.parse(entry.mentionAt ?? "") || 0);
    for (const child of entry.children) time = Math.max(time, Date.parse(child.updated_at) || 0);
    const rank = entry.section === "pinned" ? 0 : entry.section === "working" ? 1 : 2;
    return { entry, time, rank };
  }).sort((a, b) => a.rank - b.rank || b.time - a.time).map(item => item.entry);
}

export interface ActivitySectionsInput {
  /** Top-level threads; machine/space/archived filtering happens here. */
  threads: readonly ActivityThread[];
  /** Known projects; `space_id` scopes the activity view. */
  projects: readonly ActivityProject[];
  /** Active space, or null when spaces are unavailable (everything shows). */
  spaceId: SpaceId | null;
  /** Machine filter; requires `thread.machineId` or `machineOf` to resolve owners. */
  machineId?: MachineId | null;
  /** Resolve a thread's machine (`lists.ownerOf(thread.id)?.machineId`). */
  machineOf?: (thread: ActivityThread) => MachineId | undefined;
  /** Delegated/subagent children (`listState.children`), by record or array. */
  children?: readonly ActivityThread[] | Readonly<Record<string, ActivityThread>>;
  /** Live summaries (`lists.activity`). */
  activity?: readonly ActivitySummary[];
  /** Existing attention signals (`attentionSignals(listState)`). */
  signals?: AttentionSignals;
  /** Manual settle marks (desktop `nav.settled`), keyed by `activitySettlementKey`. */
  settled?: Readonly<Record<string, { seq: number; at: number }>>;
  selectedId?: string | null;
  dismissed?: ReadonlySet<string>;
  expanded?: Readonly<Record<string, boolean>>;
  collapsed?: Partial<Record<ActivitySection, boolean>>;
  attentionFilter?: boolean;
  /** Settled threads per project left out of the loaded list (`app.omitted`). */
  omitted?: Readonly<Record<string, number>>;
  now?: number;
}

const EMPTY_CHILDREN: readonly ActivityThread[] = [];
const EMPTY_SET: ReadonlySet<string> = new Set();
const EMPTY_EXPANDED: Readonly<Record<string, boolean>> = {};
const EMPTY_MENTIONS: Readonly<Record<string, string>> = {};

export function activitySettlementKey(
  thread: Pick<ActivityThread, "id" | "machineId">,
  machineId: MachineId | undefined = thread.machineId,
): string {
  return machineId ? `${machineId}:${thread.id}` : thread.id;
}

/** Opening Settled lasts only for one visit to Activity, as on desktop. */
export function rememberedActivitySections(collapsed: Partial<Record<ActivitySection, boolean>>) {
  if (collapsed.settled === undefined) return collapsed;
  const remembered = { ...collapsed };
  delete remembered.settled;
  return remembered;
}

function mergePending(a: ThreadPending | undefined, b: ThreadPending | undefined): ThreadPending | undefined {
  if (!a) return b;
  if (!b) return a;
  return { ...a, ...b };
}

export function activitySections(input: ActivitySectionsInput): ActivitySectionsResult {
  const { threads, projects, spaceId } = input;
  const signals = input.signals;
  const now = input.now ?? signals?.now ?? Date.now();
  const mentions = signals?.mentions ?? EMPTY_MENTIONS;

  // Projects in the active space; free chats belong to every space.
  const projectsById = new Map<string, ActivityProject>();
  for (const project of projects) {
    if (spaceId === null || project.space_id === spaceId) projectsById.set(project.id, project);
  }

  // Index activity summaries and the waiting requests they carry once.
  const summaryById = new Map<string, ActivitySummary>();
  const summaryByScoped = new Map<string, ActivitySummary>();
  const summaryPending = new Map<string, ThreadPending>();
  for (const summary of input.activity ?? []) {
    if (summary.machineId) summaryByScoped.set(`${summary.machineId}:${summary.thread_id}`, summary);
    if (!summaryById.has(summary.thread_id)) summaryById.set(summary.thread_id, summary);
    const waiting = pendingOf(summary);
    if (waiting) {
      const previous = summaryPending.get(summary.thread_id);
      summaryPending.set(summary.thread_id, mergePending(previous, waiting) ?? waiting);
    }
  }

  const basePending = signals?.pending;
  let effectivePending = basePending;
  if (summaryPending.size) {
    const pending: Record<string, ThreadPending> = { ...(basePending ?? {}) };
    for (const [id, waiting] of summaryPending) {
      pending[id] = mergePending(pending[id], waiting) ?? waiting;
    }
    effectivePending = pending;
  }
  const effectiveSignals: AttentionSignals = {
    ...(signals ?? {}),
    pending: effectivePending,
    mentions,
    now,
  };

  // Scope top-level threads to live, space and machine, resolving each machine once.
  const included: ActivityThread[] = [];
  const machines = new Map<ActivityThread, MachineId | undefined>();
  for (const thread of threads) {
    if (isChildThread(thread) || thread.status === "archived") continue;
    if (!isFreeChatProject(thread.project_id) && !projectsById.has(thread.project_id)) continue;
    const machine = thread.machineId ?? input.machineOf?.(thread);
    if (input.machineId != null && machine !== input.machineId) continue;
    included.push(thread);
    machines.set(thread, machine);
  }
  const includedById = new Map<string, ActivityThread[]>();
  const includedByScoped = new Map<string, ActivityThread>();
  for (const thread of included) {
    const list = includedById.get(thread.id);
    if (list) list.push(thread);
    else includedById.set(thread.id, [thread]);
    const machine = machines.get(thread);
    if (machine) includedByScoped.set(`${machine}:${thread.id}`, thread);
  }
  const topLevelFor = (machine: MachineId | undefined, id: string): ActivityThread | undefined => {
    const candidates = includedById.get(id);
    if (!candidates) return undefined;
    if (machine) {
      const scoped = includedByScoped.get(`${machine}:${id}`);
      if (scoped) return scoped;
      // A child with a known machine only attaches to a single unowned (single-machine) root.
      return candidates.length === 1 && machines.get(candidates[0]!) === undefined ? candidates[0] : undefined;
    }
    if (candidates.length === 1) return candidates[0];
    return candidates.find((thread) => machines.get(thread) === undefined);
  };

  // Visible children (working, just-settled, selected) attach only to their own root.
  const childList = !input.children
    ? EMPTY_CHILDREN
    : Array.isArray(input.children)
      ? (input.children as readonly ActivityThread[])
      : Object.values(input.children as Readonly<Record<string, ActivityThread>>);
  const visible = visibleSubagentThreads(childList, {
    selectedId: input.selectedId ?? null,
    dismissed: input.dismissed ?? EMPTY_SET,
    now,
  });
  const childById = new Map<string, ActivityThread>();
  const childByScoped = new Map<string, ActivityThread>();
  const childMachines = new Map<ActivityThread, MachineId | undefined>();
  for (const child of visible) {
    const machine = child.machineId ?? input.machineOf?.(child);
    childMachines.set(child, machine);
    if (machine) childByScoped.set(`${machine}:${child.id}`, child);
    else childById.set(child.id, child);
  }
  const childFor = (machine: MachineId | undefined, id: string): ActivityThread | undefined => {
    if (machine) {
      const scoped = childByScoped.get(`${machine}:${id}`);
      if (scoped) return scoped;
    }
    return childById.get(id);
  };
  const descendants = new Map<ActivityThread, ActivityThread[]>();
  const busy = new Set<ActivityThread>();
  for (const child of visible) {
    const startMachine = childMachines.get(child);
    // A child tagged with another machine never attaches to this machine's root.
    if (input.machineId != null && startMachine !== undefined && startMachine !== input.machineId) continue;
    let machine = startMachine;
    let rootId = child.parent_thread_id;
    const seen = new Set<string>([child.id]);
    for (let step = 0; rootId && step < 16; step++) {
      const parent = childFor(machine, rootId);
      if (!parent) break;
      if (seen.has(parent.id)) {
        rootId = undefined;
        break;
      }
      seen.add(parent.id);
      rootId = parent.parent_thread_id;
      if (!machine) machine = childMachines.get(parent);
    }
    // A root still inside the visible children (cycle or hidden ancestor) is not promoted.
    if (!rootId || childFor(machine, rootId)) continue;
    const target = topLevelFor(machine, rootId);
    if (!target) continue;
    const list = descendants.get(target);
    if (list) list.push(child);
    else descendants.set(target, [child]);
    if (isChildWorking(child)) busy.add(target);
  }

  // Omitted settled pages count into Settled, scoped like the projects.
  const omittedByProject: ActivityOmittedGroup[] = [];
  let omittedTotal = 0;
  if (input.omitted) {
    for (const [projectId, count] of Object.entries(input.omitted)) {
      if (!(count > 0)) continue;
      const free = isFreeChatProject(projectId);
      const projectName = free ? "Free chat" : projectsById.get(projectId)?.name;
      if (!projectName) continue;
      omittedTotal += count;
      omittedByProject.push({ projectId, projectName, count });
    }
  }

  const buckets: Record<ActivitySection, ActivityEntry[]> = {
    pinned: [],
    active: [],
    working: [],
    snoozed: [],
    settled: [],
  };
  const orderOf = new Map<ActivityThread, number>();
  const settledAt = new Map<ActivityEntry, number>();
  for (let index = 0; index < included.length; index++) {
    const thread = included[index]!;
    orderOf.set(thread, index);
    const machine = machines.get(thread);
    const summary = (machine && summaryByScoped.get(`${machine}:${thread.id}`)) || summaryById.get(thread.id);
    const pending = mergePending(basePending?.[thread.id], summary ? (pendingOf(summary) ?? undefined) : undefined);
    const mentionAt = mentions[thread.id];
    const busyChild = busy.has(thread);
    const summaryActive = summary
      ? summary.state != null ||
        summary.active_agents > 0 ||
        summary.active_processes > 0 ||
        summary.active_monitors > 0 ||
        (summary.active_children ?? 0) > 0
      : false;
    const hasPending = pending !== undefined;
    const snoozed = isSnoozed(thread, now) && thread.status !== "awaiting-approval" && !hasPending && !mentionAt;
    const blocked =
      thread.status === "awaiting-approval" ||
      hasPending ||
      (thread.status === "failed" && (busyChild || summaryActive));

    let section: ActivitySection;
    let settledTime: number | undefined;
    if (snoozed) section = "snoozed";
    else if (thread.pinned) section = "pinned";
    else if (blocked) section = "active";
    else if (thread.status === "running" || summaryActive || busyChild) section = "working";
    else {
      const mark = input.settled?.[activitySettlementKey(thread, machine)];
      const manual =
        !!mark &&
        mark.seq === thread.last_seq &&
        !signals?.unread?.[thread.id] &&
        !mentionAt &&
        !input.attentionFilter;
      const auto = !manual && !thread.coordinator_project_id && inOlder(thread, effectiveSignals);
      if (manual || auto) {
        section = "settled";
        const at = manual && mark ? mark.at : thread.older_at ? Date.parse(thread.older_at) : NaN;
        settledTime = Number.isFinite(at) ? at : 0;
      } else section = "active";
    }

    const canSettle =
      section !== "snoozed" &&
      !mentionAt &&
      thread.status !== "running" &&
      thread.status !== "awaiting-approval" &&
      !hasPending &&
      !summaryActive &&
      !busyChild;
    const settle: ActivityEntry["settle"] = section === "settled" ? "reopen" : canSettle ? "settle" : undefined;

    const isFree = isFreeChatProject(thread.project_id);
    const project = isFree ? null : (projectsById.get(thread.project_id) ?? null);
    const projectName = thread.ownProjectName ?? (isFree ? "Free chat" : (project?.name ?? "Project"));

    const kids = descendants.get(thread);
    let rows: ActivityRow[];
    if (!kids?.length) {
      rows = [{ thread, depth: 0, childCount: 0, open: false, child: false }];
    } else {
      const nested = nestedThreadRows(
        [thread, ...kids],
        input.expanded ?? EMPTY_EXPANDED,
        input.selectedId ?? undefined,
        () => true,
      );
      rows = nested.map((item) => ({
        thread: item.thread,
        depth: item.depth,
        childCount: item.childCount,
        open: item.open,
        child: item.thread !== thread,
      }));
    }

    const entry: ActivityEntry = {
      section,
      thread,
      rows,
      children: kids ?? EMPTY_CHILDREN,
      childCount: kids?.length ?? 0,
      busy: busyChild,
      ...(settle ? { settle } : {}),
      project,
      projectName,
      ...(machine ? { machineId: machine } : {}),
      ...(mentionAt ? { mentionAt } : {}),
    };
    if (settledTime !== undefined) settledAt.set(entry, settledTime);
    buckets[section].push(entry);
  }

  const { pinned, active, working, snoozed, settled } = buckets;
  // Unseen mentions lead Active, newest mention first; the rest keep their input order.
  if (active.length > 1 && active.some((entry) => entry.mentionAt)) {
    active.sort(
      (a, b) =>
        (b.mentionAt ?? "").localeCompare(a.mentionAt ?? "") ||
        (orderOf.get(a.thread) ?? 0) - (orderOf.get(b.thread) ?? 0),
    );
  }
  if (snoozed.length > 1) {
    snoozed.sort(
      (a, b) =>
        compareSnoozed(a.thread, b.thread) ||
        (orderOf.get(a.thread) ?? 0) - (orderOf.get(b.thread) ?? 0),
    );
  }
  if (settled.length > 1) {
    settled.sort(
      (a, b) =>
        (settledAt.get(b) ?? 0) - (settledAt.get(a) ?? 0) ||
        (orderOf.get(a.thread) ?? 0) - (orderOf.get(b.thread) ?? 0),
    );
  }

  const collapsed = input.collapsed;
  const sectionState = (
    section: ActivitySection,
    entries: ActivityEntry[],
    omitted = 0,
    groups: ActivityOmittedGroup[] = [],
  ): ActivitySectionState => ({
    entries,
    count: entries.length + omitted,
    omitted,
    omittedByProject: groups,
    open: section === "settled" ? collapsed?.settled === false : collapsed?.[section] !== true,
  });
  const sections: Record<ActivitySection, ActivitySectionState> = {
    pinned: sectionState("pinned", pinned),
    active: sectionState("active", active),
    working: sectionState("working", working),
    snoozed: sectionState("snoozed", snoozed),
    settled: sectionState("settled", settled, omittedTotal, omittedByProject),
  };
  const total = ACTIVITY_SECTIONS.reduce((sum, section) => sum + sections[section].count, 0);
  return { sections, total };
}
