// Per-turn diffs already read on this phone, shared by the edited-files card
// under a turn and the file-link diff search, so neither re-reads a turn the
// other just showed. A null entry is a turn with no readable diff.
import type { Diff } from "./protocol";

const diffs = new Map<string, Diff | null>();

export const turnDiffKey = (threadId: string, turnId: string) => `${threadId}:${turnId}`;

export function cachedTurnDiff(key: string): Diff | null | undefined {
  return diffs.get(key);
}

export function hasCachedTurnDiff(key: string): boolean {
  return diffs.has(key);
}

export function cacheTurnDiff(key: string, diff: Diff | null) {
  diffs.set(key, diff);
  if (diffs.size > 200) diffs.delete(diffs.keys().next().value!);
}

export function clearTurnDiffs(threadId: string) {
  for (const key of [...diffs.keys()]) if (key.startsWith(`${threadId}:`)) diffs.delete(key);
}
