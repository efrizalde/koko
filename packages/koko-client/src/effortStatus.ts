// What a model picker can honestly say about reasoning effort when no
// slider applies. Three states must never blur together: the connection
// provided no tier information (never worded as unsupported), the model
// has one fixed tier, and the model has no selectable tiers. The daemon
// marks catalog rows whose source reported tiers at all
// (`efforts_reported`); empty efforts without that mark is unknown, and
// a remembered refusal that the model takes no effort is known-none.

export type EffortStatus =
  | { kind: "slider" }
  | { kind: "fixed"; tier: string }
  | { kind: "unknown" }
  | { kind: "none" };

export function effortStatus(input: {
  /** Tiers the catalog lists for the model (or the agent fallback list). */
  catalog: readonly string[];
  /** Steps still offered after remembered refusals are applied. */
  steps: readonly string[];
  /** Whether the catalog source reported tier information for this model. */
  reported?: boolean;
  /** A remembered refusal says the model takes no effort at all. */
  refusedNone?: boolean;
}): EffortStatus {
  const { catalog, steps, reported, refusedNone } = input;
  if (steps.length > 1) return { kind: "slider" };
  if (steps.length === 1) return { kind: "fixed", tier: steps[0]! };
  // No step is offered. Catalog tiers that were all refused, a refusal
  // that the model takes no effort, and a source that reported an empty
  // tier list are all known-none; silence from the connection is not.
  if (refusedNone || catalog.length > 0 || reported) return { kind: "none" };
  return { kind: "unknown" };
}

/** The one compact status line for a non-slider state, or null for the slider. */
export function effortStatusLine(status: EffortStatus, formatTier: (tier: string) => string): string | null {
  switch (status.kind) {
    case "slider":
      return null;
    case "fixed":
      return `Fixed at ${formatTier(status.tier)}`;
    case "unknown":
      return "No effort tier info from this connection";
    case "none":
      return "No effort tiers to choose";
  }
}
