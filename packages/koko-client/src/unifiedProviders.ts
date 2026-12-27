// Cursor became Grok Build: one CLI, one sign-in, one model list. New chats run on Grok Build; the `cursor` kind stays
// for the chats that began on it, and for a machine that has Cursor working and no Grok Build yet.
import type { ProviderKind } from "./types.ts";

interface Listed {
  kind: ProviderKind;
  available: boolean;
}

/** The agents to choose from: Cursor's own entry only where it is still needed. `keep` is the agent a chat already runs on. */
export function selectableProviders<T extends Listed>(providers: readonly T[], keep?: ProviderKind | null): T[] {
  const grok = providers.find((provider) => provider.kind === "grok-build");
  if (!grok || keep === "cursor") return [...providers];
  return providers.filter((provider) => provider.kind !== "cursor" || (provider.available && !grok.available));
}

/** The listed agent a saved choice means now: one saved as Cursor is Grok Build when Cursor is no longer listed. */
export function savedProvider<T extends Listed>(listed: readonly T[], kind: ProviderKind | null | undefined): T | undefined {
  return listed.find((provider) => provider.kind === kind) ?? (kind === "cursor" ? listed.find((provider) => provider.kind === "grok-build") : undefined);
}
