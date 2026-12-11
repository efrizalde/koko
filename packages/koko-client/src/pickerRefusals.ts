// Picker filtering for values an agent definitively refused (issue #337).
//
// The daemon remembers refusals per agent configuration and serves them
// through `picker.refusals`; pickers re-read that memory when they open.
// A refused value stops being offered: hidden from the picker, or shown
// disabled while it is the current value so the reader can see what is
// set and change it. Uncertain failures are never in the memory, so a
// value that was never definitively refused is always offered.

import type { PermissionMode, PickerRefusals } from "./types";

export const NO_REFUSALS: PickerRefusals = {};

export function isRefusedModel(refusals: PickerRefusals, modelId: string): boolean {
  return (refusals.models ?? []).includes(modelId);
}

export function isRefusedMode(refusals: PickerRefusals, mode: PermissionMode): boolean {
  return (refusals.modes ?? []).includes(mode);
}

/** Whether a model row is offered: refused models hide, except the
 * current one, which stays visible so it can be shown disabled. */
export function modelOffered(refusals: PickerRefusals, modelId: string, currentId?: string | null): boolean {
  return !isRefusedModel(refusals, modelId) || modelId === currentId;
}

/** Whether a permission mode row is offered (same rule as models). */
export function modeOffered(refusals: PickerRefusals, mode: PermissionMode, current?: PermissionMode | null): boolean {
  return !isRefusedMode(refusals, mode) || mode === current;
}

/** The refused efforts for one model. `modelIds` carries every id the
 * model answers to (variant id, catalog id, selected id); an entry with
 * no model refuses the effort for every model. `none` means the model
 * takes no effort at all. */
export function refusedEffortsFor(
  refusals: PickerRefusals,
  modelIds: string | (string | null | undefined)[] | null,
): { efforts: Set<string>; none: boolean } {
  const ids = new Set((Array.isArray(modelIds) ? modelIds : [modelIds]).filter((id): id is string => !!id));
  const efforts = new Set<string>();
  let none = false;
  for (const entry of refusals.efforts ?? []) {
    if (entry.model && !ids.has(entry.model)) continue;
    if (entry.effort) efforts.add(entry.effort);
    else none = true;
  }
  return { efforts, none };
}

/** The effort steps a picker may offer for a model: refused steps drop
 * out, except the current effort, which stays as a refused step so the
 * control can show it disabled. When the model takes no effort, the
 * only step left is the current one (or none). */
export function offerableEfforts(
  efforts: readonly string[],
  refusals: PickerRefusals,
  modelIds: string | (string | null | undefined)[] | null,
  current?: string | null,
): { steps: string[]; refused: Set<string> } {
  const { efforts: refused, none } = refusedEffortsFor(refusals, modelIds);
  if (none) {
    return current ? { steps: [current], refused: new Set([current]) } : { steps: [], refused: new Set() };
  }
  const steps = efforts.filter((effort) => !refused.has(effort) || effort === current);
  return { steps, refused: new Set([...refused].filter((effort) => steps.includes(effort))) };
}
