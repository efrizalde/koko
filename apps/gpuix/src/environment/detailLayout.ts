export const sections = {
  environment: 'Environment', worktree: 'Local checkout or worktree', editor: 'Open in editor', scripts: 'Project scripts',
  branch: 'Branch', pullRequest: 'Pull requests', gitActions: 'Git actions', repository: 'Repositories', changes: 'Changes',
  links: 'Linked issues and PRs', lineage: 'Lineage', sideChats: 'Side chats', tasks: 'Agent tasks',
  servers: 'Servers', automations: 'Automations', pinned: 'Pinned messages', notes: 'Notes',
  usage: 'Usage limits', context: 'Context window', machineLoad: 'Machine load',
}
export type Section = keyof typeof sections
export type Hidden = Partial<Record<Section, boolean>>
export const defaults: Hidden = { usage: true, machineLoad: true }
export const defaultOrder = Object.keys(sections) as Section[]

/** The combined row this pair replaced; saved layouts still name it. */
const legacy = 'workspace'

export function sectionOrder(saved: unknown): Section[] {
  if (!Array.isArray(saved)) return defaultOrder
  // The pair takes the combined row's place, in pair order; a layout that
  // already names either row keeps its own place for it (the dedupe below).
  const expanded = saved.flatMap(id => id === legacy ? ['environment', 'worktree'] : [id])
  return [...new Set([...expanded.filter((id): id is Section => defaultOrder.includes(id as Section)), ...defaultOrder])]
}

export function sectionHidden(saved: unknown): Hidden {
  if (!saved || typeof saved !== 'object') return {}
  const { [legacy]: combined, ...rest } = saved as Record<string, unknown>
  const hidden: Hidden = {}
  for (const id of defaultOrder) if (typeof rest[id] === 'boolean') hidden[id] = rest[id]
  // Hiding the combined row hid both facts, so both rows start hidden; a row
  // the saved layout already names keeps its own choice.
  if (typeof combined === 'boolean') {
    hidden.environment ??= combined
    hidden.worktree ??= combined
  }
  return hidden
}

/** What the checkout row calls the folder: the worktree folder's own name, or the local checkout. */
export function checkoutLabel(worktreePath: string | null | undefined): string {
  if (!worktreePath) return 'Local checkout'
  const parts = worktreePath.split(/[\\/]+/).filter(Boolean)
  return parts[parts.length - 1] ?? worktreePath
}
