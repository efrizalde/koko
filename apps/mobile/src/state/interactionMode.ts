import type { InteractionMode } from "../../../../packages/koko-client/src/types.ts";

/**
 * The word a turn names its interaction mode with (#111), matching the
 * desktop transcript footer. Default turns stay unmarked, so this is null
 * for them and for blocks recorded before the mode existed.
 */
export function interactionModeLabel(
  mode: InteractionMode | undefined,
): "Plan" | "Debug" | null {
  return mode === "plan" ? "Plan" : mode === "debug" ? "Debug" : null;
}
