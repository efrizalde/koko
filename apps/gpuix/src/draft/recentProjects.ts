// Which projects the person last opened or wrote in, remembered across
// restarts. Keyed by the logical project (the same key the machine pick
// uses), so the record follows a project across its copies on other
// machines instead of naming one machine's checkout. Agent activity never
// writes here: only opening a thread and sending in one do.
import { useSyncExternalStore } from 'react'
import type { LogicalProject } from '../../../../packages/koko-client/src/machineMerge.ts'
import { isFreeChatProject, type Project } from '../../../../packages/koko-client/src/types.ts'
import { load, save } from '../shell/persist.ts'

const KEY = 'koko.recentProjects'
const KEEP = 100

/** Logical project key to when it was last used, newest kept. */
export type RecentProjects = Record<string, number>

export function parseRecentProjects(value: unknown): RecentProjects {
  if (!value || typeof value !== 'object' || Array.isArray(value)) return {}
  const entries = Object.entries(value as Record<string, unknown>)
    .filter((entry): entry is [string, number] => typeof entry[1] === 'number' && Number.isFinite(entry[1]) && entry[1] > 0)
    .sort((a, b) => b[1] - a[1])
    .slice(0, KEEP)
  return Object.fromEntries(entries)
}

let recent: RecentProjects = parseRecentProjects(load(KEY, {}))
const listeners = new Set<() => void>()

function subscribe(listener: () => void) {
  listeners.add(listener)
  return () => { listeners.delete(listener) }
}

/** The recorded use, live: recording re-renders the picker order. */
export function useRecentProjects(): RecentProjects {
  return useSyncExternalStore(subscribe, () => recent)
}

export const getRecentProjects = (): RecentProjects => recent

/** The key a listed (or own) project id is remembered under. */
export function recentProjectKey(projectId: string, logical: readonly LogicalProject[]): string {
  return logical.find((item) => item.instances.some((instance) => instance.project.id === projectId))?.key ?? projectId
}

/** Record that the person opened or wrote in a project. Free chat is not a project. */
export function recordProjectUse(projectId: string | null | undefined, logical: readonly LogicalProject[], at = Date.now()) {
  if (!projectId || isFreeChatProject(projectId)) return
  const key = recentProjectKey(projectId, logical)
  if ((recent[key] ?? 0) >= at) return
  recent = parseRecentProjects({ ...recent, [key]: at })
  save(KEY, recent)
  for (const listener of listeners) listener()
}

/** Recorded use by listed project id, for the picker order. */
export function recentAtByProjectId(
  projects: readonly Project[],
  logical: readonly LogicalProject[],
  recorded: RecentProjects = recent,
): Map<string, number> {
  const at = new Map<string, number>()
  for (const project of projects) {
    const value = recorded[recentProjectKey(project.id, logical)] ?? recorded[project.id]
    if (value) at.set(project.id, value)
  }
  return at
}

/** The most recently used of these projects, or null when none was recorded. */
export function lastUsedProjectId(
  projects: readonly Project[],
  logical: readonly LogicalProject[],
  recorded: RecentProjects = recent,
): string | null {
  let best: string | null = null
  let bestAt = -Infinity
  for (const [id, at] of recentAtByProjectId(projects, logical, recorded)) {
    if (at > bestAt) { best = id; bestAt = at }
  }
  return best
}
