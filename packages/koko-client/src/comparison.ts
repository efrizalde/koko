// Model comparison runs (#42) in thread lists, shared by desktop and mobile.
import type { Thread } from "./types.ts";

/**
 * "Compare 1 of 3" for each live run of a model comparison, oldest first.
 * Runs of one prompt share a title, so the list row needs this to tell them
 * apart before one is opened. Archiving a run drops it from the set and
 * renumbers the rest; a lone remaining run and ordinary threads get no label.
 * A run listed twice counts once, so a duplicated row cannot inflate the set.
 */
export function comparisonLabels(threads: readonly Thread[]): Map<string, string> {
  const groups = new Map<string, Thread[]>();
  const seen = new Set<string>();
  for (const thread of threads) {
    if (!thread.comparison_group_id || thread.status === "archived" || thread.inbound || seen.has(thread.id)) continue;
    seen.add(thread.id);
    const group = groups.get(thread.comparison_group_id) ?? [];
    group.push(thread);
    groups.set(thread.comparison_group_id, group);
  }
  const labels = new Map<string, string>();
  for (const group of groups.values()) {
    if (group.length < 2) continue;
    group.sort((a, b) => a.created_at.localeCompare(b.created_at) || a.id.localeCompare(b.id));
    group.forEach((thread, index) => labels.set(thread.id, `Compare ${index + 1} of ${group.length}`));
  }
  return labels;
}
