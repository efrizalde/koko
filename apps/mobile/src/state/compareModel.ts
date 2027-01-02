// Model comparison siblings on mobile (#42): runs started from one prompt
// share a comparison_group_id, the same linkage the desktop Lineage rows use.
// Pure, so it runs in tests.
import type { Thread } from "../../../../packages/koko-client/src/types.ts";

/**
 * The live runs of this thread's comparison, oldest first, this thread
 * included. Empty when the thread is not a comparison run (a blank group id
 * links nothing), when it is no longer listed live itself, or when every
 * sibling is archived: archiving
 * one run never touches the others, it just leaves the set.
 */
export function comparisonSiblings(threads: readonly Thread[], thread: Thread): Thread[] {
  const group = thread.comparison_group_id;
  if (!group?.trim()) return [];
  const siblings = threads
    .filter((t) => t.comparison_group_id === group && t.status !== "archived" && !t.inbound)
    .sort((a, b) => a.created_at.localeCompare(b.created_at) || a.id.localeCompare(b.id));
  return siblings.some((t) => t.id === thread.id) ? siblings : [];
}

/** The next run to switch to, wrapping; null when there is no other run. */
export function nextComparisonSibling(threads: readonly Thread[], thread: Thread): Thread | null {
  const siblings = comparisonSiblings(threads, thread);
  if (siblings.length < 2) return null;
  const index = siblings.findIndex((t) => t.id === thread.id);
  return siblings[(index + 1) % siblings.length] ?? null;
}
