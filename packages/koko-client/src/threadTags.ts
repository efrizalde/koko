// Thread tags (#307): the person's own labels for organizing the sidebar
// (urgent, waiting, experiment). The daemon owns the stored list and
// normalizes every edit; these helpers mirror its bounds so editors and
// filters agree with what will come back, and so every client parses the
// same comma-separated field the same way.

/** The most tags one thread carries (the daemon's `MAX_THREAD_TAGS`). */
export const MAX_THREAD_TAGS = 8;
/** The longest tag, in characters (the daemon's `MAX_THREAD_TAG_CHARS`). */
export const MAX_THREAD_TAG_CHARS = 24;

/**
 * A tag list as the daemon stores it: trimmed, inner whitespace collapsed,
 * empties and case-insensitive duplicates dropped (the first spelling
 * wins), each tag cut to 24 characters and the list to 8.
 */
export function normalizeThreadTags(tags: readonly string[] | null | undefined): string[] {
  const out: string[] = [];
  for (const tag of tags ?? []) {
    const cleaned = [...tag.split(/\s+/).filter(Boolean).join(" ")].slice(0, MAX_THREAD_TAG_CHARS).join("").trimEnd();
    if (!cleaned || out.some((kept) => kept.toLowerCase() === cleaned.toLowerCase())) continue;
    out.push(cleaned);
    if (out.length === MAX_THREAD_TAGS) break;
  }
  return out;
}

/** The editor field for a thread's tags: one comma-separated line. */
export function formatThreadTags(tags: readonly string[] | null | undefined): string {
  return normalizeThreadTags(tags).join(", ");
}

/** What the editor field means: split on commas, then normalize. */
export function parseThreadTags(text: string): string[] {
  return normalizeThreadTags(text.split(","));
}

/** Every tag in use across `threads`, first spelling wins, sorted for a filter menu. */
export function allThreadTags(threads: readonly { tags?: readonly string[] | null }[]): string[] {
  const seen = new Map<string, string>();
  for (const thread of threads)
    for (const tag of thread.tags ?? []) {
      const key = tag.toLowerCase();
      if (!seen.has(key)) seen.set(key, tag);
    }
  return [...seen.values()].sort((a, b) => a.localeCompare(b));
}

/** Whether a thread carries `tag` (case-insensitive); no tag chosen matches everything. */
export function threadHasTag(thread: { tags?: readonly string[] | null }, tag: string | null | undefined): boolean {
  if (!tag) return true;
  return (thread.tags ?? []).some((kept) => kept.toLowerCase() === tag.toLowerCase());
}
