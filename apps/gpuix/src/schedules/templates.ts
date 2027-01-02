// The desktop side of the starter templates (#301): the templates themselves live in
// `packages/koko-client/src/scheduleTemplates.ts`, shared with mobile. Here are the Suggested
// section's rules and the editor's agent/model pick rules.
import { SCHEDULE_TEMPLATES, type ScheduleTemplate } from '../../../../packages/koko-client/src/scheduleTemplates.ts'

export { SCHEDULE_TEMPLATES, templatePrefill, type ScheduleTemplate } from '../../../../packages/koko-client/src/scheduleTemplates.ts'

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

/** A saved agent or model the current lists don't know, or know only by a blank name, stays visible by its saved name, never blank. */
export function agentLabel(saved: string | null | undefined, known: string | undefined, fallback: string): string {
  return known?.trim() ? known : saved?.trim() ? saved : fallback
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
