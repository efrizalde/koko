// Starter templates (#301): ready-made schedules that prefill the editor unsaved, so a person sees what a
// schedule is good for and edits before anything is created. Shared by desktop and mobile so the same
// examples read identically on both. Prompts stay generic and safe: report, fix on a branch, open a pull
// request; never merge, deploy or delete on their own.
import type { ScheduleTiming } from './types.ts'

export interface ScheduleTemplate {
  id: string
  name: string
  /** One line for the card, under the name. */
  blurb: string
  prompt: string
  timing: ScheduleTiming
  /** Desktop glyph name in `nav/glyphs.ts` (`N`); mobile maps the template id to its own symbols. */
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

/** The template a route or link names, or undefined for an unknown id (the editor opens blank). */
export function scheduleTemplate(id: string | undefined): ScheduleTemplate | undefined {
  return SCHEDULE_TEMPLATES.find((template) => template.id === id)
}
