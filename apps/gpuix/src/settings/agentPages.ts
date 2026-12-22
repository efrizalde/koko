import type { SettingsSectionId } from './sections.ts'

export const AGENT_PAGES = [
  { value: 'agents', label: 'Installed' },
  { value: 'browse', label: 'Browse' },
  { value: 'models', label: 'Models' },
  { value: 'behavior', label: 'Behavior' },
  { value: 'coordinator', label: 'Coordinator' },
  { value: 'updates', label: 'Updates' },
] as const

export type AgentPage = typeof AGENT_PAGES[number]['value']

/** Settings search and links from a thread must open the page containing their target. */
export function agentPageFor(section: SettingsSectionId | null): AgentPage {
  switch (section) {
    case 'acp-agents': return 'browse'
    case 'omp-profiles':
    case 'image-support':
    case 'audio-support': return 'models'
    case 'delegation':
    case 'questions':
    case 'compaction': return 'behavior'
    case 'coordinator-defaults':
    case 'coordinator-tools': return 'coordinator'
    case 'agent-updates': return 'updates'
    default: return 'agents'
  }
}
