// Pure presentation rules for the thread header: ancestor breadcrumb and
// single-line labels. No React Native imports, so node tests can import it.

export type HeaderThread = {
  id: string;
  parent_thread_id?: string | null;
  title?: string | null;
};

/**
 * The topmost known ancestor. A broken chain ends at the last parent id the
 * daemon reported.
 */
export function mainConversation(
  thread: Pick<HeaderThread, "id" | "parent_thread_id">,
  threads: readonly HeaderThread[],
): { id: string; title?: string } | null {
  const byId = new Map(threads.map((item) => [item.id, item]));
  const seen = new Set<string>([thread.id]);
  let id = thread.parent_thread_id ?? null;
  let found: { id: string; title?: string } | null = null;
  while (id && !seen.has(id)) {
    seen.add(id);
    const parent = byId.get(id);
    found = { id, title: parent?.title ?? undefined };
    id = parent?.parent_thread_id ?? null;
  }
  return found;
}

/**
 * Collapse a header label to one line: runs of whitespace, including newlines
 * and tabs, become a single space; an empty label falls back to the caller's
 * default. Visual truncation stays on the Text (`numberOfLines={1}`) so it
 * follows the reader's Dynamic Type and the width left by the controls.
 */
export function compactHeaderText(raw: string | null | undefined, fallback: string): string {
  const text = (raw ?? "").replace(/\s+/g, " ").trim();
  return text || fallback;
}

/** Project and branch compacted into one subtitle; either side may be missing. */
export function headerSubtitle(
  projectLabel: string | null | undefined,
  branch: string | null | undefined,
): string {
  return [compactHeaderText(projectLabel, ""), compactHeaderText(branch, "")].filter(Boolean).join(" · ");
}
