// The new chat project picker's order and search, as plain functions.
// Recorded use (the last project a thread was opened or written in) comes
// first; before any use is recorded, the newest thread decides, then the
// name. A thread's creation time stands in for its age, never its update
// time, so agent activity alone cannot move a project up the list.
import { foldSearchText } from '../../../../packages/koko-client/src/searchText.ts'
import { isSubagentThread } from '../../../../packages/koko-client/src/subagents.ts'
import type { Project, Thread } from '../../../../packages/koko-client/src/types.ts'

/** One picker row: the project, plus the hint that tells same-name projects apart. */
export interface PickerProject {
  project: Project
  hint?: string
}

/**
 * Projects in picker order: most recently used first (recorded use by
 * listed project id), then by newest thread, then by name.
 */
export function orderPickerProjects(
  projects: readonly Project[],
  threads: readonly Thread[],
  recentAt: ReadonlyMap<string, number>,
  machineNameOf?: (projectId: string) => string | undefined,
): PickerProject[] {
  const newest = new Map<string, number>()
  for (const thread of threads) {
    if (thread.parent_thread_id || thread.delegation || isSubagentThread(thread)) continue
    const at = Date.parse(thread.created_at)
    if (Number.isNaN(at)) continue
    if (at > (newest.get(thread.project_id) ?? -Infinity)) newest.set(thread.project_id, at)
  }
  const hints = projectHints(projects, machineNameOf)
  return [...projects]
    .sort((a, b) =>
      (recentAt.get(b.id) ?? -Infinity) - (recentAt.get(a.id) ?? -Infinity)
      || (newest.get(b.id) ?? -Infinity) - (newest.get(a.id) ?? -Infinity)
      || a.name.localeCompare(b.name)
      || a.path.localeCompare(b.path))
    .map((project) => ({ project, ...(hints.get(project.id) ? { hint: hints.get(project.id) } : {}) }))
}

/** The project a new chat starts in: the most recently used, else the picker order's first. */
export function preselectedProjectId(
  projects: readonly Project[],
  threads: readonly Thread[],
  recentAt: ReadonlyMap<string, number>,
): string | null {
  return orderPickerProjects(projects, threads, recentAt)[0]?.project.id ?? null
}

/**
 * A short hint for projects that share a name: the parent folder, and the
 * machine when the parent folder does not tell them apart either. Unique
 * names get no hint, so the common list stays one word per row.
 */
export function projectHints(
  projects: readonly Project[],
  machineNameOf?: (projectId: string) => string | undefined,
): Map<string, string> {
  const byName = new Map<string, Project[]>()
  for (const project of projects) {
    const key = project.name.trim().toLowerCase()
    byName.set(key, [...(byName.get(key) ?? []), project])
  }
  const hints = new Map<string, string>()
  for (const group of byName.values()) {
    if (group.length < 2) continue
    const parents = group.map((project) => parentFolder(project.path))
    for (const [index, project] of group.entries()) {
      const parent = parents[index]
      const parentShared = parents.some((other, at) => at !== index && other === parent)
      const machine = machineNameOf?.(project.id)
      const hint = parent && !parentShared ? parent : machine && parent ? `${parent} on ${machine}` : machine ?? parent
      if (hint) hints.set(project.id, hint)
    }
  }
  return hints
}

/** The folder above a project path, by its last segment (`work` for `/home/me/work/app`). */
export function parentFolder(path: string): string | undefined {
  const parts = path.split(/[\\/]+/).filter(Boolean)
  return parts.length > 1 ? parts[parts.length - 2] : undefined
}

/**
 * Search text with separators and camel-case folded away, so `my app`
 * matches `my-app`, `my_app` and `MyApp` alike. Accents fold the way the
 * shared search folds them (`cafe` finds `café`), and letters outside
 * Latin scripts stay, so a Japanese name is searchable at all.
 */
export function foldProjectSearch(text: string): string {
  const spaced = text
    .replace(/([\p{Ll}0-9])(\p{Lu})/gu, '$1 $2')
    .replace(/(\p{Lu}+)(\p{Lu}\p{Ll})/gu, '$1 $2')
  return foldSearchText(spaced)
    .replace(/[^\p{L}\p{M}\p{N}]+/gu, ' ')
    .trim()
    .replace(/\s+/g, ' ')
}

/**
 * How well a project matches a search, or null for no match. Name matches
 * outrank path matches; an exact or prefix name beats a loose one.
 */
export function projectSearchScore(project: Project, query: string): number | null {
  const folded = foldProjectSearch(query)
  if (!folded) return 0
  const tokens = folded.split(' ')
  const compact = folded.replace(/ /g, '')
  const name = foldProjectSearch(project.name)
  const path = foldProjectSearch(project.path)
  const nameTokens = name.split(' ')
  const pathTokens = path.split(' ')
  const everyToken = (words: string[]) => tokens.every((token) => words.some((word) => word.startsWith(token)))
  if (name === folded) return 100
  if (name.startsWith(folded)) return 90
  if (everyToken(nameTokens)) return 80
  if (name.includes(folded)) return 70
  if (name.replace(/ /g, '').includes(compact)) return 65
  if (tokens.every((token) => name.includes(token))) return 60
  if (everyToken(pathTokens)) return 40
  if (path.includes(folded)) return 30
  if (path.replace(/ /g, '').includes(compact)) return 25
  if (tokens.every((token) => name.includes(token) || path.includes(token))) return 10
  return null
}

/** The picker rows a search keeps, best matches first; ties keep picker order. */
export function filterPickerProjects(rows: readonly PickerProject[], query: string): PickerProject[] {
  if (!foldProjectSearch(query)) return [...rows]
  return rows
    .map((row, index) => ({ row, index, score: projectSearchScore(row.project, query) }))
    .filter((entry): entry is { row: PickerProject; index: number; score: number } => entry.score !== null)
    .sort((a, b) => b.score - a.score || a.index - b.index)
    .map((entry) => entry.row)
}

/** Whether a plain label (Free chat, Add project) matches a search. */
export function labelMatchesSearch(label: string, query: string): boolean {
  const folded = foldProjectSearch(query)
  if (!folded) return true
  const name = foldProjectSearch(label)
  return folded.split(' ').every((token) => name.split(' ').some((word) => word.startsWith(token)) || name.includes(token))
}

/** What a screen reader hears as the picker search changes. */
export function projectPickerSpoken(state: { query: string; results: number; selected: string }): string {
  if (!foldProjectSearch(state.query)) return `Project: ${state.selected}.`
  if (!state.results) return 'No project matches.'
  return `${state.results} ${state.results === 1 ? 'project' : 'projects'}. Project: ${state.selected}.`
}
