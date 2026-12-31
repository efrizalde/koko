import type { SettingsSectionId } from './sections.ts'

export const PROJECT_PAGES = [
  { value: 'projects', label: 'Projects' },
  { value: 'defaults', label: 'Global defaults' },
] as const

export type ProjectPage = typeof PROJECT_PAGES[number]['value']

/** Settings search and deep links open the sub-page containing their target section. */
export function projectPageFor(section: SettingsSectionId | null): ProjectPage {
  switch (section) {
    case 'project-defaults-worktrees':
    case 'project-defaults-threads':
    case 'project-defaults-source':
      return 'defaults'
    default:
      return 'projects'
  }
}
