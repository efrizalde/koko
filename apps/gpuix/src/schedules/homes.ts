// Where a schedule lives (#297): the machine that keeps it, stores it and fires its timer. A schedule whose Runs on is a
// machine that keeps its own schedules (`schedules.home.v1`) lives there; "This computer", "Any computer" and an older
// machine keep it where it was made. The list shows every reachable machine's schedules together, each read from that
// machine's daemon; one that is away shows its last list, marked unavailable. Pure, so the rules are tested alone.
import type { ProjectId, Schedule, ScheduleDraft, ScheduleMachine } from '../../../../packages/koko-client/src/types.ts'

/** The machine that keeps a schedule: `''` is this computer, else that machine's id. */
export type Holder = string

/** A schedule as the list shows it: where it lives, and whether that machine can be reached now. */
export type ListedSchedule = Schedule & { holder: Holder; unavailable?: boolean }

/** One machine's last list. */
export interface MachineList {
  schedules: Schedule[]
  /** Read from the cache: the machine is away now. */
  offline: boolean
}

/** The list's key: the same id on two machines (a move that got no answer) shows as two rows. */
export const listKey = (holder: Holder, id: string) => (holder ? `${holder}/${id}` : id)

/** Empty machine ids in a schedule refer to its holder, not necessarily the machine showing this window. */
export function belongsToThread(schedule: ListedSchedule, threadId: string, machineId: string | undefined, localId: string | undefined): boolean {
  if (schedule.thread_id !== threadId || schedule.thread_policy !== 'continue') return false
  return (schedule.thread_machine_id || schedule.holder || localId) === (machineId || localId)
}

/** Every machine's schedules, keyed by `listKey`. */
export function mergeLists(lists: Record<Holder, MachineList>): Record<string, ListedSchedule> {
  const out: Record<string, ListedSchedule> = {}
  for (const [holder, list] of Object.entries(lists)) {
    for (const schedule of list.schedules) out[listKey(holder, schedule.id)] = { ...schedule, holder, ...(list.offline ? { unavailable: true } : {}) }
  }
  return out
}

/** What the editor needs to know about the machines. */
export interface Machines {
  /** This computer's machine id, when it is in a network. */
  localId?: string
  /** Whether a machine keeps the schedules that run on it. */
  keeps: (machineId: string) => boolean
}

/** The real machine id of a holder. */
export const holderMachine = (holder: Holder, m: Machines) => holder || m.localId || ''

/**
 * Runs on as this window says it: "This computer" is this one, so a schedule kept on fedora that runs "home" runs on fedora,
 * and one that names this computer runs here.
 */
export function viewMachine(machine: ScheduleMachine, holder: Holder, m: Machines, names: (id: string) => string | undefined): ScheduleMachine {
  if (machine.kind === 'home') return holder ? { kind: 'fixed', machine_id: holder, name: names(holder) ?? holder } : machine
  if (machine.kind === 'fixed' && m.localId && machine.machine_id === m.localId) return { kind: 'home' }
  return machine
}

/** The machine a schedule with this Runs on is kept by. `current` is where it is now (`undefined` for a new one). */
export function homeFor(view: ScheduleMachine, current: Holder | undefined, m: Machines): Holder {
  if (view.kind === 'home') return ''
  if (view.kind === 'fixed' && view.machine_id !== m.localId && m.keeps(view.machine_id)) return view.machine_id
  return current ?? ''
}

/**
 * The zone a draft carries: a new schedule takes its keeper's zone, once that computer has answered with one (`zones`,
 * from its own schedule list). An unknown keeper leaves the current zone, and an existing schedule always keeps its saved
 * zone, even when Runs on changes.
 */
export function draftZone({ editing, keeper, current, zones }: { editing: boolean; keeper: Holder; current: string; zones: Record<Holder, string> }): string {
  if (editing) return current
  return zones[keeper] || current
}

/** A schedule made before machines kept their own: it runs on a machine that could keep it, but lives elsewhere. */
export function moveOffer(schedule: ListedSchedule, m: Machines, online: (id: string) => boolean): string | null {
  if (schedule.unavailable || schedule.machine.kind !== 'fixed') return null
  const target = schedule.machine.machine_id
  if (target === holderMachine(schedule.holder, m) || !m.keeps(target) || !online(target)) return null
  return target
}

// ---- projects: each machine names its own checkout of a project with its own id ----

/** One project as the window lists it, with each machine's copy. */
export interface ProjectCopies {
  /** The id the window lists it under. */
  listed: ProjectId
  copies: { machineId: string; projectId: ProjectId }[]
}

/** A schedule's project as the window lists it. */
export function listedProject(projectId: ProjectId, holder: Holder, projects: ProjectCopies[]): ProjectId {
  if (!holder) return projectId
  return projects.find((p) => p.copies.some((c) => c.machineId === holder && c.projectId === projectId))?.listed ?? projectId
}

/** The keeping machine's own id for a listed project, or `null` when it has no copy. */
export function projectOn(listed: ProjectId, holder: Holder, m: Machines, projects: ProjectCopies[]): ProjectId | null {
  if (!holder) return listed
  const project = projects.find((p) => p.listed === listed || p.copies.some((c) => c.projectId === listed))
  if (!project) return null
  return project.copies.find((c) => c.machineId === holder)?.projectId ?? null
}

/** A draft (in the window's terms) as the machine it is sent to takes it: that machine's project id. Runs on is the same
 * either way: "home" is only ever this computer's, and a named machine is named on every machine. */
export function draftFor(draft: ScheduleDraft, projectId: ProjectId): ScheduleDraft {
  return { ...draft, project_id: projectId }
}
