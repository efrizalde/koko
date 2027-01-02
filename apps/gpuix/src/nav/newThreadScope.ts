// Where a generic New Thread lands (issue #146, owner-picked Option A): the
// thread on screen's project first, then the project last opened or written
// in, then the active Space, then the sidebar's machine filter, then a free
// chat. A free-chat thread on screen is the absence of scope, not a chosen
// project, so it falls through. Pure: the caller gathers the signals; this
// decides. Explicit project entry points (project rows, palette project
// items, coordinators) bypass this entirely.

export interface NewThreadScopeInput {
  /** The project of the thread on screen, or null when there is none or it is a free chat. */
  threadProjectId: string | null
  /** The project last opened or written in, already scoped to the active Space, or null. */
  recentProjectId?: string | null
  /** The active Space's non-free projects in the reader's order; empty when Spaces are off or the Space has none. */
  spaceProjectIds: readonly string[]
  /** The sidebar's validated machine filter, or null for all machines. */
  machineFilter: string | null
  /** Projects with a checkout on the filtered machine, in the reader's order. */
  machineProjectIds: readonly string[]
  /** Whether a project has a checkout on the filtered machine. */
  projectOnMachine: (projectId: string) => boolean
}

export interface NewThreadScope {
  /** The project the draft starts in, or null for a free chat. */
  projectId: string | null
  via: 'thread' | 'recent' | 'space' | 'machine' | 'free'
  /**
   * The machine to pin for the draft: the filtered machine, when the chosen
   * project has a checkout there. Null leaves the machine target to its
   * usual resolution (last used for the project, else this machine).
   */
  machineId: string | null
}

export function resolveNewThreadScope(input: NewThreadScopeInput): NewThreadScope {
  const pin = (projectId: string): string | null =>
    input.machineFilter && input.projectOnMachine(projectId) ? input.machineFilter : null
  if (input.threadProjectId) return { projectId: input.threadProjectId, via: 'thread', machineId: pin(input.threadProjectId) }
  if (input.recentProjectId) return { projectId: input.recentProjectId, via: 'recent', machineId: pin(input.recentProjectId) }
  const spaceProject = input.spaceProjectIds[0]
  if (spaceProject) return { projectId: spaceProject, via: 'space', machineId: pin(spaceProject) }
  const machineProject = input.machineFilter ? input.machineProjectIds[0] : undefined
  if (machineProject) return { projectId: machineProject, via: 'machine', machineId: input.machineFilter }
  return { projectId: null, via: 'free', machineId: null }
}
