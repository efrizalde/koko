// The merged lists as `state.ts` shows them (design §5.2 step 2).
//
// The app's lists stay `Project[]` / `Thread[]`: the machine the user is at keeps
// its own objects untouched, so one machine looks and costs what it always did.
// Other machines add to them:
//
// - A project that exists on several machines is one row: the local checkout when
//   the user has one, else the first machine's. Projects only another machine has
//   use their replicated placement, falling back to the default space.
// - A thread of another machine is listed under that row: its `project_id` becomes
//   the row's project, `ownProjectId` keeps its own, and `machineId` names its owner.
//   Everything that looks a project up by `thread.project_id` keeps working.
//
// Remapped objects are memoized per source object, so a refresh that changed one
// machine leaves every other row the same object.
import { logicalSpace, prepareSpacePlacements } from '../../../../packages/koko-client/src/spacePlacements.ts'
import { isChildThread, isInboundThread, isRemoteChildThread } from '../../../../packages/koko-client/src/subagents.ts'
import { scopedKey, type LogicalProject, type MachineThread, type MergedThread } from '../../../../packages/koko-client/src/machineMerge.ts'
import type { MergedView } from '../../../../packages/koko-client/src/machines.ts'
import { byPinnedThenNewestLive } from '../liveProgress.ts'
import { FREE_CHAT_PROJECT_ID, isFreeChatProject, type MachineId, type Project, type Thread } from '../../../../packages/koko-client/src/types.ts'

/** A thread as the app lists it. The machine the user is at has none of the extra fields. */
export type StateThread = Thread & {
  /** The owning machine; unset for the machine the user is at. */
  machineId?: MachineId
  /** The thread's own project on its machine, when `project_id` was moved to the merged row. */
  ownProjectId?: string
  /** The own project's name, when it differs from the merged row's project name (a subfolder project listed under its repository). */
  ownProjectName?: string
  /** The owning machine is not reachable: this is its last cached copy. */
  offline?: boolean
  lastSeenAt?: number
}

export interface MergedLists {
  projects: Project[]
  /** Threads of other machines, ready to be listed with the local ones. */
  threads: StateThread[]
  /**
   * Delegated children other machines run for a thread, ready for `nav.children`: `parent_thread_id` names the thread that
   * delegated them (their `origin`), so the transcript's launch card and the sidebar find them like a local child. With them,
   * the subagents and delegated children of other machines' threads on those machines (`MergeInput.children`).
   */
  children: StateThread[]
  /** Machines that have a checkout of a listed project, by the listed project's id. */
  machinesOf: Map<string, MachineId[]>
  /** Copies of a listed project whose folder is gone on their machine, by the listed project's id. */
  goneOf: Map<string, GoneCopy[]>
}

/** A machine's copy of a group project whose repositories are all missing on disk: its folder is gone. */
export interface GoneCopy {
  machineId: MachineId
  /** That machine's own project id. */
  projectId: string
}

/** Whether a project's folder is gone: a group whose every repository is missing. */
export const folderGone = (project: Project) =>
  project.kind === 'group' && (project.members?.length ?? 0) > 0 && project.members!.every((member) => member.status !== 'ok')

export interface MergeInput {
  view: MergedView
  localProjects: readonly Project[]
  /** The space remote-only projects are listed in (the default space), or null. */
  spaceOfForeign: () => string | null
  /** Children of other machines' threads on their own machine (`nav/remoteChildren.ts` `RemoteChildStore`). */
  children?: ReadonlyMap<MachineId, readonly Thread[]>
}

export class ListMerger {
  private readonly foreignProjects = new WeakMap<Project, { space: string | null; project: Project }>()
  private readonly remapped = new WeakMap<Thread, { projectId: string; ownName?: string; offline: boolean; lastSeenAt?: number; result: StateThread }>()

  merge(input: MergeInput): MergedLists {
    const { view, localProjects } = input
    prepareSpacePlacements(view.projects)
    const local = view.machines.find((machine) => machine.isLocal)?.machineId
    const defaultSpace = input.spaceOfForeign()
    const localIds = new Set(localProjects.map((project) => project.id))
    const machinesOf = new Map<string, MachineId[]>()
    const goneOf = new Map<string, GoneCopy[]>()
    const noteGone = (listed: string, instances: LogicalProject['instances']) => {
      const gone = instances.filter((instance) => folderGone(instance.project)).map((instance) => ({ machineId: instance.machineId, projectId: instance.project.id }))
      if (gone.length) goneOf.set(listed, gone)
    }
    const shown = new Map<string, string>()   // logical key -> listed project id
    const projects: Project[] = [...localProjects]
    const remoteOnly: Project[] = []
    for (const logical of view.projects) {
      const here = local ? logical.instances.find((instance) => instance.machineId === local && localIds.has(instance.project.id)) : undefined
      if (here) {
        shown.set(logical.key, here.project.id)
        machinesOf.set(here.project.id, logical.instances.map((instance) => instance.machineId))
        noteGone(here.project.id, logical.instances)
        continue
      }
      // Free chat is every machine's; a remote one is listed with the local "Chats".
      if (logical.instances.every((instance) => isFreeChatProject(instance.project.id))) { shown.set(logical.key, FREE_CHAT_PROJECT_ID); continue }
      const primary = logical.primary.project
      const space = logicalSpace(logical, defaultSpace)
      let entry = this.foreignProjects.get(primary)
      if (!entry || entry.space !== space) {
        entry = { space, project: space === null ? primary : { ...primary, space_id: space } }
        this.foreignProjects.set(primary, entry)
      }
      remoteOnly.push(entry.project)
      shown.set(logical.key, primary.id)
      machinesOf.set(primary.id, logical.instances.map((instance) => instance.machineId))
      noteGone(primary.id, logical.instances)
    }
    projects.push(...remoteOnly)
    // A thread whose own project is a subfolder of the repository it is listed under keeps that
    // project's name, so its row names the subfolder project, not the repository group.
    const shownName = new Map(projects.map((project) => [project.id, project.name]))
    const ownNameOf = (machineId: MachineId, projectId: string, listedId: string) => {
      for (const logical of view.projects)
        for (const instance of logical.instances)
          if (instance.machineId === machineId && instance.project.id === projectId)
            return instance.project.name !== shownName.get(listedId) ? instance.project.name : undefined
      return undefined
    }
    const threads: StateThread[] = []
    const children: StateThread[] = []
    for (const merged of view.threads.all) {
      if (merged.machineId === local) continue
      const thread = merged.thread as MachineThread
      // The hidden threads that record another machine's tool calls are never listed, even from a cached copy of an older list.
      if (isInboundThread(thread) || thread.status === 'archived') continue
      const listedId = shown.get(merged.projectKey) ?? thread.project_id
      const ownName = ownNameOf(merged.machineId, thread.project_id, listedId)
      if (isRemoteChildThread(thread)) children.push(this.remap(merged, listedId, ownName))
      else if (!isChildThread(thread)) threads.push(this.remap(merged, listedId, ownName))
    }
    if (input.children?.size) {
      // Listed under the project row their own project is shown in, like the machine's other threads.
      const projectOf = new Map<string, string>()
      for (const logical of view.projects) for (const instance of logical.instances) projectOf.set(scopedKey(instance.machineId, instance.project.id), logical.key)
      for (const [machineId, list] of input.children) {
        const machine = view.machines.find((summary) => summary.machineId === machineId)
        if (!machine || machine.isLocal) continue
        for (const thread of list) {
          if (thread.status === 'archived' || isInboundThread(thread)) continue
          const projectKey = projectOf.get(scopedKey(machineId, thread.project_id)) ?? `local:${machineId}:${thread.project_id}`
          const merged: MergedThread = { key: scopedKey(machineId, thread.id), machineId, thread, projectKey, offline: machine.offline, ...(machine.offline && machine.lastSeenAt !== undefined ? { lastSeenAt: machine.lastSeenAt } : {}) }
          const listedId = shown.get(projectKey) ?? thread.project_id
          children.push(this.remap(merged, listedId, ownNameOf(machineId, thread.project_id, listedId)))
        }
      }
    }
    return { projects, threads, children, machinesOf, goneOf }
  }

  private remap(merged: MergedThread, projectId: string, ownName?: string): StateThread {
    const thread = merged.thread as Thread
    const offline = merged.offline
    const own = projectId === thread.project_id ? undefined : thread.project_id
    const old = this.remapped.get(thread)
    if (old && old.projectId === projectId && old.ownName === ownName && old.offline === offline && old.lastSeenAt === merged.lastSeenAt) return old.result
    const result: StateThread = {
      ...thread,
      project_id: projectId,
      ...(isRemoteChildThread(thread) ? { parent_thread_id: thread.origin!.thread_id! } : {}),
      machineId: merged.machineId,
      ...(own ? { ownProjectId: own } : {}),
      ...(ownName ? { ownProjectName: ownName } : {}),
      ...(offline ? { offline: true } : {}),
      ...(merged.lastSeenAt !== undefined ? { lastSeenAt: merged.lastSeenAt } : {}),
    }
    this.remapped.set(thread, { projectId, ownName, offline, ...(merged.lastSeenAt !== undefined ? { lastSeenAt: merged.lastSeenAt } : {}), result })
    return result
  }
}

/** Pinned first, then newest (live progress while running, #658): the order the sidebar lists threads in. */
export const byPinnedThenNewest = byPinnedThenNewestLive

/** A thread's project on the machine that owns it. */
export const ownProjectOf = (thread: Pick<StateThread, 'project_id' | 'ownProjectId'>) => thread.ownProjectId ?? thread.project_id

/**
 * A daemon's answer in listed form: the answer's fields, with the mapping only the listed row
 * knows kept from it (its machine, the merged `project_id`, `ownProjectId`, `ownProjectName`).
 * The answer names none of those, so listing it raw reads as a local thread in its own project.
 * Clearings stay explicit: an absent diff layout or tag list clears the remembered choice, and
 * the reply preview and next-turn target survive only when the answer is the listed thread
 * itself and carries neither. A created thread (hand off) inherits the mapping, never those.
 */
export function asListed(listed: StateThread, answer: Thread): StateThread {
  const same = listed.id === answer.id
  return {
    ...answer,
    project_id: listed.project_id,
    ...(listed.machineId ? { machineId: listed.machineId } : {}),
    ...(listed.ownProjectId ? { ownProjectId: listed.ownProjectId } : {}),
    ...(listed.ownProjectName ? { ownProjectName: listed.ownProjectName } : {}),
    diff_layout: answer.diff_layout ?? null,
    tags: answer.tags ?? [],
    ...(same && answer.latest_reply_preview == null && listed.latest_reply_preview != null ? { latest_reply_preview: listed.latest_reply_preview } : {}),
    ...(same && answer.next_turn_target == null && listed.next_turn_target != null ? { next_turn_target: listed.next_turn_target } : {}),
  }
}

/** Replace the listed row an answer belongs to: same id on the same machine, never a same-id row of another machine. */
export function replaceListed(threads: readonly StateThread[], listed: StateThread, answer: Thread): StateThread[] {
  const row = asListed(listed, answer)
  return threads.map((t) => (t.id === answer.id && t.machineId === listed.machineId ? row : t))
}
