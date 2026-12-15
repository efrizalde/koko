// Schedules on the phone (#200): every machine's schedules, each read from the daemon of the machine that keeps it, as the
// desktop's Schedules page reads them (`apps/gpuix/src/schedules/store.ts`). A machine that is away shows its last list from
// the phone's offline copy (`listCache.ts`), marked last known, and its rows take no action until it is back. Pause, resume
// and run now go to the keeping machine, which checks the phone's access as it does the desktop's.
import { useSyncExternalStore } from "react";
import type { MachineId, Schedule, ScheduleRun } from "./protocol";
import { listCache } from "./listCache";
import { problemModel, type ProblemModel } from "./problems";
import { activeEnvironment, machineHub, onEnvironmentReset, rpc } from "./runtime";
import { mergeLists, type ListedSchedule } from "./schedulesModel";

const METHOD_NOT_FOUND = -32601;

/** A machine the list reads. */
export interface ScheduleMachine {
  machineId: MachineId;
  name: string;
  /** Not reachable now: its saved copy is shown. */
  offline: boolean;
}

interface State {
  schedules: ListedSchedule[];
  loaded: boolean;
  /** Each machine's failed read, by machine id. */
  errors: Record<MachineId, ProblemModel>;
}

let lists: Record<MachineId, { schedules: Schedule[]; offline: boolean }> = {};
let state: State = { schedules: [], loaded: false, errors: {} };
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

onEnvironmentReset(() => {
  generation++;
  lists = {};
  state = { schedules: [], loaded: false, errors: {} };
  listeners.forEach((fn) => fn());
});

/** The machines that keep schedules: every machine of the network, else the one computer the phone is at. */
export function scheduleMachines(): ScheduleMachine[] {
  const hub = machineHub();
  const machines = hub.view().machines;
  if (machines.length) return machines.map((m) => ({ machineId: m.machineId, name: m.name, offline: m.offline }));
  const id = hub.primaryMachineId ?? activeEnvironment()?.id;
  return id ? [{ machineId: id, name: activeEnvironment()?.name ?? "your computer", offline: false }] : [];
}

/** The live machines' lists again, and the away machines' saved copies. */
export async function loadSchedules(machines = scheduleMachines()) {
  const token = ++generation;
  const errors: Record<MachineId, ProblemModel> = {};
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
      try {
        const result = await rpc("schedules.list", {}, machine.machineId);
        if (token !== generation) return;
        lists[machine.machineId] = { schedules: result.schedules, offline: false };
        listCache().put(machine.machineId, "schedules", result.schedules);
      } catch (error) {
        if (token !== generation) return;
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
  if (token === generation) publish({ loaded: true, errors });
}

function put(schedule: Schedule, holder: MachineId) {
  const list = lists[holder] ?? { schedules: [], offline: false };
  lists[holder] = { ...list, schedules: [...list.schedules.filter((s) => s.id !== schedule.id), schedule] };
  listCache().put(holder, "schedules", lists[holder]!.schedules);
  publish();
}

/** Pause or resume, on the machine that keeps it. Throws what the machine said. */
export async function setScheduleEnabled(schedule: ListedSchedule, enabled: boolean): Promise<void> {
  put(await rpc("schedules.set_enabled", { id: schedule.id, enabled }, schedule.holder), schedule.holder);
}

/** One run outside its timing, on the machine that keeps it; the next due time stays. Throws what the machine said. */
export async function runScheduleNow(schedule: ListedSchedule): Promise<ScheduleRun> {
  const run = await rpc("schedules.run", { id: schedule.id }, schedule.holder);
  // The row's last run follows; a full read also brings the daemon's own changes.
  const { holder, unavailable: _unavailable, ...saved } = schedule;
  put({ ...saved, last_run: run }, holder);
  return run;
}
