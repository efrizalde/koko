import type { SettingsSectionId } from './sections.ts'

export const APPEARANCE_PAGES = [
  { value: 'all', label: 'All' },
  { value: 'theme', label: 'Theme' },
  { value: 'background', label: 'Background' },
  { value: 'interface', label: 'Interface' },
  { value: 'workspace', label: 'Workspace' },
] as const

export type AppearancePage = typeof APPEARANCE_PAGES[number]['value']

/** Settings search and deep links must open the sub-page containing their target. */
export function appearancePageFor(section: SettingsSectionId | null): AppearancePage {
  switch (section) {
    case 'background-canvas':
      return 'background'
    case 'icons':
    case 'size':
    case 'motion':
    case 'privacy':
      return 'interface'
    case 'composer-style':
    case 'transcript':
    case 'reading':
    case 'panels':
    case 'editor':
    case 'diffs':
      return 'workspace'
    default:
      return 'theme'
  }
}
