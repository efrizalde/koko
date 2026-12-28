/**
 * Spoken summary for the Tasks pane. The Working row already names the
 * first load, and a failed load with no rows speaks through its alert, so
 * both stay silent here. The settled line names the open tasks by the
 * sections on screen, with the shown count honest when the pane caps the
 * list. The task store is global and filtering is synchronous, so a
 * thread switch never speaks the previous project's counts.
 */
export const TASKS_EMPTY_TITLE = 'No open tasks'
export const TASKS_EMPTY_BODY = 'Tasks for this project appear here.'
const TASKS_EMPTY = `${TASKS_EMPTY_TITLE}. ${TASKS_EMPTY_BODY}`

export function tasksPaneSpoken(input: {
  loaded: boolean
  failed: boolean
  total: number
  shown: number
  sections: { label: string; count: number }[]
}): string {
  if (!input.loaded) return ''
  if (input.failed && input.total === 0) return ''
  if (input.total === 0) return TASKS_EMPTY
  const open = input.shown < input.total
    ? `${input.shown} of ${input.total} open tasks shown`
    : `${input.total} open ${input.total === 1 ? 'task' : 'tasks'}`
  const sections = input.sections.filter(section => section.count > 0)
    .map(section => `${section.count} ${section.label}`)
  return sections.length ? `Tasks ready. ${open}. ${sections.join(', ')}.` : `Tasks ready. ${open}.`
}
