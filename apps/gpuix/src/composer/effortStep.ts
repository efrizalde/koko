// Reasoning effort from the keyboard (#494): the range the picker offers,
// one step within it, and where the shipped pair may act. The range is the
// model footer's own (`ModelPicker.tsx` `ModelFooter`), shared here so the
// slider and the keys can never disagree about the available steps: the
// selected variant's efforts, else the model's, else the agent's supported
// list when no model is picked; refused steps drop out, except a refused
// current effort, which stays so stepping away from it still works.
import { selectedVariant, selectorEffort } from '../../../../packages/koko-client/src/models.ts'
import { NO_REFUSALS, offerableEfforts } from '../../../../packages/koko-client/src/pickerRefusals.ts'
import type { PickerRefusals, ProviderModel } from '../../../../packages/koko-client/src/types.ts'

export interface EffortRange {
  /** The steps on offer, lowest first, refused ones removed but for the current. */
  steps: string[]
  /** Steps in `steps` the agent refused (only ever the current one). */
  refused: Set<string>
  /** The effort in force: the picked one, the selector's, or the default. */
  value: string | null
  /** The model's default effort, when it names one. */
  defaultEffort: string | null
  /** The catalog steps before refusals drop out (the picker's reset reads them). */
  catalogEfforts: readonly string[]
}

export function effortRange(input: {
  current: ProviderModel | undefined
  model?: string | null
  effort?: string | null
  /** The agent's supported efforts, for when no model is picked. */
  fallbackEfforts?: readonly string[]
  refusals?: PickerRefusals
}): EffortRange {
  const { current, model, effort } = input
  const variant = selectedVariant(current, model)
  const modelEfforts = variant?.efforts?.length ? variant.efforts : current?.efforts
  const catalogEfforts = modelEfforts?.length || (model && current) ? modelEfforts ?? [] : input.fallbackEfforts ?? []
  const defaultEffort = variant?.default_effort ?? current?.default_effort ?? null
  const value = effort ?? selectorEffort(current, model) ?? defaultEffort
  const { steps, refused } = offerableEfforts(catalogEfforts, input.refusals ?? NO_REFUSALS, [variant?.id, current?.id, model], value)
  return { steps, refused, value, defaultEffort, catalogEfforts }
}

/**
 * One step from `value` in `direction`, or null at the end of the range:
 * the key then passes through instead of being swallowed. Refused steps
 * are stepped over, never onto. A value outside the range (a stale pick
 * the catalog no longer offers) enters at the near end.
 */
export function stepEffort(range: Pick<EffortRange, 'steps' | 'refused'>, value: string | null, direction: -1 | 1): string | null {
  const { steps, refused } = range
  const at = value == null ? -1 : steps.indexOf(value)
  if (at === -1) {
    const entered = direction === 1 ? steps.find((step) => !refused.has(step)) : [...steps].reverse().find((step) => !refused.has(step))
    return entered ?? null
  }
  for (let next = at + direction; next >= 0 && next < steps.length; next += direction) {
    if (!refused.has(steps[next]!)) return steps[next]!
  }
  return null
}

/**
 * Where the effort keys may act, as a snapshot the composer reads at the
 * press. The pair belongs to the composer surface: it stands down for a
 * terminal, a preview or other tab, a file editor, a request card, and any
 * text field but this composer's own editor, and while an overlay, menu,
 * dialog, palette, or Settings owns the keyboard. Focus and the draft are
 * never touched; the chip is the only thing that changes.
 */
export interface EffortKeySurface {
  readOnly: boolean
  paneFocused: boolean
  paneFrozen: boolean
  pageHome: boolean
  settingsOpen: boolean
  paletteOpen: boolean
  navOverlayOpen: boolean
  overlayOpen: boolean
  chatTabActive: boolean
  terminalFocused: boolean
  /** The dock holds the keyboard (a preview, terminal, or file there). */
  dockFocused: boolean
  editorFocused: boolean
  cardFocused: boolean
  /** A text field other than this composer's editor holds the keyboard. */
  otherEditableFocused: boolean
  composing: boolean
  canPickModel: boolean
}

export function effortKeyAllowed(surface: EffortKeySurface): boolean {
  return surface.canPickModel
    && !surface.readOnly
    && surface.paneFocused
    && !surface.paneFrozen
    && surface.pageHome
    && !surface.settingsOpen
    && !surface.paletteOpen
    && !surface.navOverlayOpen
    && !surface.overlayOpen
    && surface.chatTabActive
    && !surface.terminalFocused
    && !surface.dockFocused
    && !surface.editorFocused
    && !surface.cardFocused
    && !surface.otherEditableFocused
    && !surface.composing
}
