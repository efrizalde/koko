// Schedules on the phone: every machine's schedules, each read from the daemon of the machine that keeps it, as the
// desktop's Schedules page reads them (`apps/gpuix/src/schedules/store.ts`). A machine that is away shows its last list from
// the phone's offline copy (`listCache.ts`), marked last known, and its rows take no action until it is back. Every
// action (pause, resume, run now, create, edit, delete, move, approve) goes to the keeping machine, which checks the
// phone's access as it does the desktop's.
import { useSyncExternalStore } from "react";
import { isOutcomeUnknown, type MachineId, type Schedule, type ScheduleDraft, type SchedulesChangedNotification, type ScheduleRun, type ScheduleSessionsOnDelete, type SchedulesDeleteResult, type ScheduleTiming, type SchedulesPreviewResult } from "./protocol";
import { listCache } from "./listCache";
import { problemModel, type ProblemModel } from "./problems";
import { activeEnvironment, machineHub, onEnvironmentReset, rpc } from "./runtime";
import { applyScheduleChange, mergeLists, rollbackEnabled, type ListedSchedule } from "./schedulesModel";
import { replaySchedulePositions } from "../../../../packages/koko-client/src/listReplay";
import { showToast } from "../ui/Toast";

const METHOD_NOT_FOUND = -32601;

/** A machine the list reads. */
export interface ScheduleMachine {
  machineId: MachineId;
  name: string;
  /** Not reachable now: its saved copy is shown. */
  offline: boolean;
  /** Its local IANA time zone from presence (#732), before its schedule list has loaded. */
  timeZone?: string;
}

interface State {
  schedules: ListedSchedule[];
  /** Each keeper's local zone, as its last list result reported it (#732). */
  zones: Record<MachineId, string>;
  loaded: boolean;
  /** Each machine's failed read, by machine id. */
  errors: Record<MachineId, ProblemModel>;
}

let lists: Record<MachineId, { schedules: Schedule[]; offline: boolean }> = {};
let state: State = { schedules: [], zones: {}, loaded: false, errors: {} };
let generation = 0;
const listeners = new Set<() => void>();
function publish(patch: Partial<State> = {}) {
  state = { ...state, schedules: mergeLists(lists), ...patch };
  listeners.forEach((fn) => fn());
}
const subscribe = (fn: () => void) => {
  listeners.add(fn);
  return () => void listeners.delete(fn);
};

export function useScheduleList() {
  return useSyncExternalStore(subscribe, () => state);
}

/**
 * A list read in flight for one keeper, and the rows confirmed while it runs
 * (`listReplay.ts`, as on the desktop): their position replays over the
 * read's snapshot instead of being put back, and the change schedules one
 * follow-up read rather than joining this one, which may predate it.
 */
interface ScheduleRead {
  puts: Map<string, Schedule>;
  drops: Set<string>;
  again: boolean;
}
const scheduleReads = new Map<MachineId, Set<ScheduleRead>>();
function beginScheduleRead(holder: MachineId): ScheduleRead {
  const read: ScheduleRead = { puts: new Map(), drops: new Set(), again: false };
  const active = scheduleReads.get(holder) ?? new Set();
  active.add(read);
  scheduleReads.set(holder, active);
  return read;
}
function finishScheduleRead(holder: MachineId, read: ScheduleRead, snapshot: Schedule[]): { schedules: Schedule[]; again: boolean } {
  scheduleReads.get(holder)?.delete(read);
  return { schedules: replaySchedulePositions(snapshot, read.puts.values(), read.drops), again: read.again };
}
function noteSchedulePut(holder: MachineId, schedule: Schedule) {
  const before = lists[holder]?.schedules.find((row) => row.id === schedule.id);
  if (before && JSON.stringify(before) === JSON.stringify(schedule)) return;
  for (const read of scheduleReads.get(holder) ?? []) {
    read.puts.set(schedule.id, schedule);
    read.drops.delete(schedule.id);
    read.again = true;
  }
}
function noteScheduleDrop(holder: MachineId, id: string) {
  if (!lists[holder]?.schedules.some((row) => row.id === id)) return;
  for (const read of scheduleReads.get(holder) ?? []) {
    read.drops.add(id);
    read.puts.delete(id);
    read.again = true;
  }
}

onEnvironmentReset(() => {
  generation++;
  scheduleReads.clear();
  for (const watch of watches.values()) watch.off();
  watches.clear();
  lists = {};
  state = { schedules: [], zones: {}, loaded: false, errors: {} };
  listeners.forEach((fn) => fn());
});

/** The machines that keep schedules: every machine of the network, else the one computer the phone is at. */
export function scheduleMachines(): ScheduleMachine[] {
  const hub = machineHub();
  const machines = hub.view().machines;
  if (machines.length) return machines.map((m) => ({ machineId: m.machineId, name: m.name, offline: m.offline, timeZone: m.timeZone }));
  const id = hub.primaryMachineId ?? activeEnvironment()?.id;
  return id ? [{ machineId: id, name: activeEnvironment()?.name ?? "your computer", offline: false }] : [];
}

/** The live machines' lists again, and the away machines' saved copies. */
export async function loadSchedules(machines = scheduleMachines()) {
  const token = ++generation;
  let again = false;
  const errors: Record<MachineId, ProblemModel> = {};
  const zones: Record<MachineId, string> = { ...state.zones };
  // A machine that left the phone takes its rows with it.
  for (const id of Object.keys(lists)) if (!machines.some((m) => m.machineId === id)) delete lists[id];
  await Promise.all(
    machines.map(async (machine) => {
      const saved = () => {
        const cached = listCache().get<Schedule>(machine.machineId, "schedules");
        if (cached) lists[machine.machineId] = { schedules: cached, offline: true };
        else if (lists[machine.machineId]) lists[machine.machineId] = { ...lists[machine.machineId]!, offline: true };
      };
      if (machine.offline) return saved();
      const read = beginScheduleRead(machine.machineId);
      try {
        const result = await rpc("schedules.list", {}, machine.machineId);
        const finished = finishScheduleRead(machine.machineId, read, result.schedules);
        if (token !== generation) return;
        again = again || finished.again;
        lists[machine.machineId] = { schedules: finished.schedules, offline: false };
        if (result.time_zone) zones[machine.machineId] = result.time_zone;
        listCache().put(machine.machineId, "schedules", finished.schedules);
      } catch (error) {
        const finished = finishScheduleRead(machine.machineId, read, []);
        if (token !== generation) return;
        again = again || finished.again;
        // A Koko from before schedules simply has none.
        if ((error as { code?: number } | null)?.code === METHOD_NOT_FOUND) {
          delete lists[machine.machineId];
          return;
        }
        saved();
        errors[machine.machineId] = problemModel(error, { action: "load the schedules", machine: machine.name });
      }
    }),
  );
  if (token === generation) publish({ loaded: true, errors, zones });
  // A change confirmed during this read gets one follow-up read, so fields
  // the replay does not carry (a new name, say) land without another event.
  if (again && token === generation) await loadSchedules(machines);
}

/**
 * Live changes from each keeping machine (`schedules.changed`, the feed the desktop list uses):
 * a schedule created, paused, or run elsewhere updates its row in place. One subscription per
 * machine and client, reference-counted, so reconnects and repeated screens never multiply it;
 * an away machine keeps its last known list, marked as such.
 */
const watches = new Map<MachineId, { client: object; off: () => void; refs: number }>();
export function watchSchedules(machines = scheduleMachines()): () => void {
  const held: MachineId[] = [];
  for (const machine of machines) {
    if (machine.offline) continue;
    let client: ReturnType<ReturnType<typeof machineHub>["clientFor"]>;
    try {
      client = machineHub().clientFor(machine.machineId);
    } catch {
      continue;
    }
    const existing = watches.get(machine.machineId);
    if (existing && existing.client === client) {
      existing.refs++;
    } else {
      existing?.off();
      const holder = machine.machineId;
      const off = client.onNotification("schedules.changed", (params) => {
        if (!params || typeof params !== "object") return;
        const change = params as SchedulesChangedNotification;
        if (change.deleted_id) noteScheduleDrop(holder, change.deleted_id);
        if (change.schedule) noteSchedulePut(holder, change.schedule);
        lists = applyScheduleChange(lists, holder, change);
        // A block or pause surfaces at once (#460), even when the schedule is otherwise quiet.
        if (change.attention) showToast(change.schedule ? `${change.schedule.name}: ${change.attention}` : change.attention, undefined, 10_000);
        const list = lists[holder];
        if (list) listCache().put(holder, "schedules", list.schedules);
        publish();
      });
      watches.set(holder, { client, off, refs: 1 });
    }
    held.push(machine.machineId);
  }
  return () => {
    for (const holder of held) {
      const watch = watches.get(holder);
      if (!watch) continue;
      if (--watch.refs <= 0) {
        watch.off();
        watches.delete(holder);
      }
    }
  };
}

function put(schedule: Schedule, holder: MachineId) {
  noteSchedulePut(holder, schedule);
  const list = lists[holder] ?? { schedules: [], offline: false };
  lists[holder] = { ...list, schedules: [...list.schedules.filter((s) => s.id !== schedule.id), schedule] };
  listCache().put(holder, "schedules", lists[holder]!.schedules);
  publish();
}

/**
 * Pause or resume, on the machine that keeps it. The row flips at once; a refusal restores the
 * enabled flag (only that field, so a live change meanwhile stands) and throws what the machine said.
 */
export async function setScheduleEnabled(schedule: ListedSchedule, enabled: boolean): Promise<void> {
  const { holder, unavailable: _unavailable, ...saved } = schedule;
  put({ ...saved, enabled }, holder);
  try {
    put(await rpc("schedules.set_enabled", { id: schedule.id, enabled }, holder), holder);
  } catch (error) {
    lists = rollbackEnabled(lists, holder, schedule.id, enabled, schedule.enabled);
    const list = lists[holder];
    if (list) listCache().put(holder, "schedules", list.schedules);
    publish();
    throw error;
  }
}

/**
 * One run outside its timing, on the machine that keeps it; the next due time stays. The keeper
 * answers on accept (#497), so the run may still be starting. Throws what the machine said; a
 * sent-but-unanswered request throws an outcome-unknown error after refreshing the list, so the
 * caller never reads it as a plain failure worth an immediate re-run.
 */
export async function runScheduleNow(schedule: ListedSchedule): Promise<ScheduleRun> {
  let run: ScheduleRun;
  try {
    run = await rpc("schedules.run", { id: schedule.id }, schedule.holder);
  } catch (error) {
    if (isOutcomeUnknown(error)) void loadSchedules();
    throw error;
  }
  // The row's last run follows; a full read also brings the daemon's own changes.
  const { holder, unavailable: _unavailable, ...saved } = schedule;
  put({ ...saved, last_run: run }, holder);
  return run;
}

function removeFrom(holder: MachineId, id: string) {
  noteScheduleDrop(holder, id);
  const list = lists[holder];
  if (!list) return;
  lists[holder] = { ...list, schedules: list.schedules.filter((s) => s.id !== id) };
  listCache().put(holder, "schedules", lists[holder]!.schedules);
  publish();
}

/** Create on the machine that will keep it. Throws what the machine said. */
export async function createSchedule(
  draft: ScheduleDraft,
  keeper: MachineId,
): Promise<Schedule> {
  const schedule = await rpc("schedules.create", draft, keeper);
  put(schedule, keeper);
  return schedule;
}

/** Save an edited draft where the schedule lives. Throws what the machine said. */
export async function saveSchedule(
  schedule: ListedSchedule,
  draft: ScheduleDraft,
): Promise<Schedule> {
  const saved = await rpc("schedules.update", { id: schedule.id, draft }, schedule.holder);
  put(saved, schedule.holder);
  return saved;
}

/**
 * Move the timer (and, with a draft, the edited settings) to another machine. The row leaves the
 * old keeper's list and joins the new one's.
 */
export async function moveSchedule(
  schedule: ListedSchedule,
  target: MachineId,
  draft?: ScheduleDraft,
): Promise<Schedule> {
  const moved = await rpc(
    "schedules.move",
    { id: schedule.id, machine_id: target, ...(draft ? { draft } : {}) },
    schedule.holder,
  );
  removeFrom(schedule.holder, schedule.id);
  put(moved, target);
  return moved;
}

/**
 * Delete on the keeper, doing `sessions` with the threads its runs started (#301; keep is the
 * default the dialog offers first). Archive and delete touch only that schedule's sessions, here
 * and on the machines its runs started on; when one cannot be reached the daemon refuses and the
 * schedule stays, so the person can choose again. Pause and delete stop a run in progress.
 */
export async function deleteSchedule(
  schedule: ListedSchedule,
  sessions: ScheduleSessionsOnDelete = "keep",
): Promise<SchedulesDeleteResult> {
  const result = await rpc("schedules.delete", { id: schedule.id, sessions }, schedule.holder);
  removeFrom(schedule.holder, schedule.id);
  return result;
}

/** Approve exactly the content the hash names; a newer edit is refused by the daemon. */
export async function approveSchedule(schedule: ListedSchedule, contentHash: string): Promise<Schedule> {
  const approved = await rpc("schedules.approve", { id: schedule.id, content_hash: contentHash }, schedule.holder);
  put(approved, schedule.holder);
  return approved;
}

/** The schedule and its past runs, fresh from the keeper. */
export async function loadScheduleRuns(
  schedule: ListedSchedule,
): Promise<{ schedule: Schedule; runs: ScheduleRun[]; older_runs_exist?: boolean }> {
  const result = await rpc("schedules.get", { id: schedule.id, run_limit: 50 }, schedule.holder);
  put(result.schedule, schedule.holder);
  return result;
}

/** Opening a schedule clears its unseen failed-run count. */
export async function markScheduleSeen(schedule: ListedSchedule): Promise<void> {
  if (!(schedule.unseen_failed_runs ?? 0)) return;
  put(await rpc("schedules.mark_seen", { id: schedule.id }, schedule.holder), schedule.holder);
}

/** The daemon's next-runs preview for a draft timing: the same answer the desktop shows. */
export async function previewSchedule(
  timing: ScheduleTiming,
  timeZone: string,
  keeper: MachineId,
): Promise<SchedulesPreviewResult> {
  return rpc("schedules.preview", { timing, time_zone: timeZone, count: 5 }, keeper);
}

/**
 * Whether a machine stays reachable while the others sleep: keep-reachable is on and its login
 * item starts the daemon. False when it cannot be asked.
 */
export async function machineStaysOn(machineId: MachineId): Promise<boolean> {
  try {
    const status = await rpc("network.status", {}, machineId);
    const reachable = status.keep_reachable;
    return !!reachable?.enabled && (!!reachable.registered || !!reachable.running || !!reachable.external);
  } catch {
    return false;
  }
}
