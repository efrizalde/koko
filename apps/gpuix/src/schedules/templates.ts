// Starter templates (#301): ready-made schedules that prefill the editor unsaved, so a person sees what a
// schedule is good for and edits before anything is created. The same three are the Suggested section's
// automations until one like them exists or is dismissed. Prompts stay generic and safe: report, fix on a
// branch, open a pull request; never merge, deploy or delete on their own.
import type { ScheduleTiming } from '../../../../packages/koko-client/src/types.ts'

export interface ScheduleTemplate {
  id: string
  name: string
  /** One line for the card, under the name. */
  blurb: string
  prompt: string
  timing: ScheduleTiming
  /** Glyph name in `nav/glyphs.ts` (`N`), resolved by the page. */
  icon: 'alert' | 'filter' | 'refresh'
}

export const SCHEDULE_TEMPLATES: ScheduleTemplate[] = [
  {
    id: 'nightly-test-self-healing',
    name: 'Nightly test self-healing',
    blurb: 'Run the tests overnight, fix what broke',
    prompt:
      'Run the project’s test suite. If everything passes, say so in one line. If tests fail, work out whether the code or the test is wrong, make the smallest fix on a new branch, run the failing tests again, and open a pull request describing the failure and the fix. Do not merge anything.',
    timing: { kind: 'daily', time: '02:00' },
    icon: 'alert',
  },
  {
    id: 'pr-gatekeeper',
    name: 'PR gatekeeper',
    blurb: 'Watch open pull requests for blockers',
    prompt:
      'Check the open pull requests. For each one, report whether its checks pass, whether it has merge conflicts, and whether it is waiting on review. Flag anything that has been blocked for more than a day and say what would unblock it. Do not merge, approve or close anything.',
    timing: { kind: 'weekly', days: [1, 2, 3, 4, 5], time: '09:00' },
    icon: 'filter',
  },
  {
    id: 'dependency-watch',
    name: 'Dependency watch',
    blurb: 'Outdated and vulnerable dependencies, weekly',
    prompt:
      'Check for outdated dependencies and known vulnerabilities. Update patch and minor versions, run the test suite, and open a pull request if it passes. List major-version updates and anything you could not update, with the reason. Do not merge anything.',
    timing: { kind: 'weekly', days: [1], time: '07:30' },
    icon: 'refresh',
  },
]

/** The editor prefill for a template: name, prompt and timing, unsaved. Every-hours timings re-anchor to now. */
export function templatePrefill(template: ScheduleTemplate, now = new Date()): { prompt: string; name: string; timing: ScheduleTiming } {
  const timing = template.timing.kind === 'every_hours' ? { ...template.timing, from: now.toISOString() } : template.timing
  return { prompt: template.prompt, name: template.name, timing }
}

/**
 * The Suggested automations beside the templates: templates with no schedule like them yet (same name,
 * however it was made) and not dismissed. While the list is loading or failed the section draws nothing,
 * so this returns none until `loaded` and no `failed`.
 */
export function suggestedTemplates(input: {
  loaded: boolean
  failed: boolean
  scheduleNames: readonly string[]
  dismissed: ReadonlySet<string>
}): ScheduleTemplate[] {
  if (!input.loaded || input.failed) return []
  const existing = new Set(input.scheduleNames.map((name) => name.trim().toLowerCase()))
  return SCHEDULE_TEMPLATES.filter((template) => !input.dismissed.has(template.id) && !existing.has(template.name.toLowerCase()))
}

/** A saved agent or model the current lists don't know stays visible by its saved name, never blank. */
export function agentLabel(saved: string | null | undefined, known: string | undefined, fallback: string): string {
  return known ?? (saved?.trim() ? saved : fallback)
}

/**
 * Picking a different agent clears the model: a model name from one agent is a typo on another. A model
 * picked from the new agent's own list (`choiceModel`) is kept; re-picking the same agent keeps both.
 */
export function modelAfterAgentPick(
  currentKind: string,
  nextKind: string,
  currentModel: string | null,
  choiceModel?: string,
): string | null {
  if (nextKind === currentKind) return choiceModel ?? currentModel
  return choiceModel ?? null
}
