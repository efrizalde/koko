export const sections = {
  workspace: 'Environment and worktree', editor: 'Open in editor', scripts: 'Project scripts',
  branch: 'Branch', pullRequest: 'Pull requests', gitActions: 'Git actions', repository: 'Repositories', changes: 'Changes',
  links: 'Linked issues and PRs', lineage: 'Lineage', sideChats: 'Side chats', tasks: 'Agent tasks',
  servers: 'Servers', automations: 'Automations', pinned: 'Pinned messages', notes: 'Notes',
  usage: 'Usage limits', context: 'Context window', machineLoad: 'Machine load',
}
export type Section = keyof typeof sections
export type Hidden = Partial<Record<Section, boolean>>
export const defaults: Hidden = { usage: true, machineLoad: true }
export const defaultOrder = Object.keys(sections) as Section[]

export function sectionOrder(saved: unknown): Section[] {
  if (!Array.isArray(saved)) return defaultOrder
  return [...new Set([...saved.filter((id): id is Section => defaultOrder.includes(id)), ...defaultOrder])]
}
