// Where a new thread runs (machine network design §6.1, decision Q35). Pure and shared by the GPUIX and mobile composers:
// the picker's rows, the default machine, and the payload a send to an away machine queues in the outbox.
//
// A logical project is every machine's checkout of one repository (`machineMerge.ts`). The picker lists each machine in the
// network: those with a checkout can be chosen, online or not (an offline one queues the send), and those without one are
// offered setup on desktop before they can become the send target. A free chat has no project, so every machine counts as having it.

import { balancedChoice, type BalanceInput, type Eligibility } from "./machineBalance.ts";
import { completeProvisionProject } from "./provision.ts";
import type { LogicalProject, ProjectInstance } from "./machineMerge.ts";
import type { MachineSummary } from "./machines.ts";
import type { MachineId, OutboxOp, Project, ProjectId, ThreadsCreateParams } from "./types.ts";

/** The key a free chat's last machine is remembered under (it has no project). */
export const FREE_CHAT_MACHINE_KEY = "free";

export type MachineChoiceState = "online" | "offline" | "no-checkout";

/** One row of the picker. */
export interface MachineChoice {
  machineId: MachineId;
  name: string;
  isLocal: boolean;
  state: MachineChoiceState;
  /** The machine's own project id for this repository; unset for a free chat or a machine without a checkout. */
  projectId?: ProjectId;
  /** That machine's checkout (its path, worktree default, accounts), for the lists and the create. */
  project?: Project;
  /** Free to choose: it has a checkout (a paused or offline machine queues the send). */
  selectable: boolean;
  /** Learned often-offline by the daemon serving the member list (`MachineCard::often_offline`). */
  oftenOffline?: boolean;
  /** The row's second line. */
  detail: string;
}

/** Whether a machine can take a send right now. `relaying` and `needs-update` still answer calls. */
export function machineReachable(status: MachineSummary["status"]): boolean {
  return status === "online" || status === "relaying" || status === "needs-update";
}

export interface ChoicesInput {
  machines: readonly Pick<MachineSummary, "machineId" | "name" | "status" | "isLocal" | "oftenOffline">[];
  /** The logical project the thread starts in; `null` for a free chat. */
  project: Pick<LogicalProject, "instances"> | null;
  sourceProject?: Project;
}

/** The picker's rows in machine order (the machine you are at first, the app's own order after). */
export function machineChoices({ machines, project, sourceProject = project?.instances[0]?.project }: ChoicesInput): MachineChoice[] {
  const byMachine = new Map<MachineId, ProjectInstance>((project?.instances ?? []).map((instance) => [instance.machineId, instance]));
  const rows = machines.map((machine): MachineChoice => {
    const reachable = machineReachable(machine.status);
    const instance = byMachine.get(machine.machineId);
    if (project && (!instance || !completeProvisionProject(sourceProject, instance.project))) {
      return { machineId: machine.machineId, name: machine.name, isLocal: machine.isLocal, state: "no-checkout", selectable: false, detail: instance ? "Missing repositories · add to this machine…" : "No checkout · add to this machine…" };
    }
    const often = machine.oftenOffline ? " · often offline" : "";
    return {
      machineId: machine.machineId,
      name: machine.name,
      isLocal: machine.isLocal,
      state: reachable ? "online" : "offline",
      ...(instance ? { projectId: instance.project.id, project: instance.project } : {}),
      selectable: true,
      ...(machine.oftenOffline ? { oftenOffline: true } : {}),
      detail: reachable
        ? `${machine.status === "needs-update" ? "Online · needs an update" : "Online"}${often}`
        : `Offline${often} · sends when it returns`,
    };
  });
  return rows.sort((a, b) => Number(b.isLocal) - Number(a.isLocal));
}

/**
 * Projects show the chip whenever several machines are known, including those that need setup.
 * Free chats retain their existing rule: more than one machine online.
 */
export function showMachinePicker(choices: readonly MachineChoice[], project: unknown | null): boolean {
  const usable = choices.filter((choice) => choice.selectable);
  if (project) return choices.length > 1;
  return usable.filter((choice) => choice.state === "online").length > 1;
}

export interface DefaultInput {
  choices: readonly MachineChoice[];
  /** The machine this project last started a thread on, if any. */
  lastUsed?: MachineId | null;
}

/**
 * Q35: the last machine used for this project, else the machine you are at (on the phone, the paired member), else the first
 * online one. A remembered machine that no longer has the project, or is gone from the network, is skipped.
 */
export function defaultMachine({ choices, lastUsed }: DefaultInput): MachineId | undefined {
  const usable = choices.filter((choice) => choice.selectable);
  if (lastUsed) {
    const remembered = usable.find((choice) => choice.machineId === lastUsed);
    if (remembered) return remembered.machineId;
  }
  return (usable.find((choice) => choice.isLocal) ?? usable.find((choice) => choice.state === "online") ?? usable[0])?.machineId;
}

/** The key a project's last machine is remembered under: the logical project's key, or the free chat's. */
export const machineMemoryKey = (project: Pick<LogicalProject, "key"> | null | undefined): string => project?.key ?? FREE_CHAT_MACHINE_KEY;

/**
 * Resolve the machine a draft sends to: the draft's own pick when it is still selectable, else the default. `picked` is the
 * draft's choice and `remembered` the last machine used for the project.
 */
export function resolveMachine(choices: readonly MachineChoice[], picked: MachineId | null | undefined, remembered: MachineId | null | undefined): MachineChoice | undefined {
  const id = (picked && choices.find((choice) => choice.machineId === picked && choice.selectable)?.machineId) ?? defaultMachine({ choices, lastUsed: remembered });
  return choices.find((choice) => choice.machineId === id);
}

export interface TargetResolution {
  choice?: MachineChoice;
  /** Balancing picked it (no manual pick stands): the draft names it as automatic, with `reason`. */
  auto: boolean;
  /** Why balancing picked it, one plain sentence; set only when `auto`. */
  reason?: string;
}

/**
 * Resolve the machine a draft sends to, with balancing: a manual pick for this draft always wins;
 * otherwise balancing (when on) picks by weight, eligibility and load; otherwise the ordinary
 * default, unless that machine is known to have no usable account for the chosen model and
 * another checkout is not known to lack one. A default whose accounts are still being read
 * (`unknown`) keeps the thread, so the pick does not jump while lists load. `manual` is the pick
 * made in the picker for this draft, `remembered` the last machine the project ran on.
 */
export function resolveTarget(
  choices: readonly MachineChoice[],
  input: {
    manual?: MachineId | null;
    remembered?: MachineId | null;
    balance?: BalanceInput;
    /** Per machine: can it run the chosen model? Absent means unknown. Read with balancing off too. */
    eligibility?: ReadonlyMap<MachineId, Eligibility>;
  },
): TargetResolution {
  const manual = input.manual && choices.find((choice) => choice.machineId === input.manual && choice.selectable);
  if (manual) return { choice: manual, auto: false };
  if (input.balance?.prefs.enabled) {
    const pick = balancedChoice(choices, { ...input.balance, lastUsed: input.balance.lastUsed ?? input.remembered });
    const choice = pick && choices.find((candidate) => candidate.machineId === pick.machineId);
    if (pick && choice) return { choice, auto: true, reason: pick.reason };
    return { choice: resolveMachine(choices, null, input.remembered), auto: false };
  }
  const fallback = resolveMachine(choices, null, input.remembered);
  const eligibility = input.eligibility ?? input.balance?.eligibility;
  if (!fallback || eligibility?.get(fallback.machineId) !== "no") return { choice: fallback, auto: false };
  // Unknown counts as usable, as in balancing: the phone never knows a yes for another machine,
  // and a slow account read must not strand the thread on a machine known to be a dead end.
  // Online first, then known to work, then picker order.
  const alternatives = choices
    .map((choice, index) => ({ choice, index }))
    .filter(({ choice }) => choice.selectable && eligibility.get(choice.machineId) !== "no")
    .sort(
      (a, b) =>
        Number(b.choice.state === "online") - Number(a.choice.state === "online") ||
        Number(eligibility.get(b.choice.machineId) === "yes") - Number(eligibility.get(a.choice.machineId) === "yes") ||
        a.index - b.index,
    );
  return { choice: alternatives[0]?.choice ?? fallback, auto: false };
}

/** The outbox operation for a new thread an away machine will make: the composer's `threads.create` parameters, with ids fixed now. */
export function queuedCreate(params: ThreadsCreateParams & { thread_id: string }, operationId?: string): OutboxOp {
  return { kind: "thread_create", payload: params, ...(operationId ? { operation_id: operationId } : {}) };
}
