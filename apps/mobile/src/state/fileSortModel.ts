// Sorting the phone's file list: by name, size, or most recently changed,
// folders grouped before files in every order and ties falling back to name.
// The choice is remembered per project; an unreadable saved value falls back
// to name order. Sorting runs on entries already loaded for the open folder,
// and search results keep their relevance order (the caller never sorts them).
import type { FileEntry } from "./protocol";

export type FileSort = "name" | "size" | "recent";
export const FILE_SORTS: { value: FileSort; label: string }[] = [
  { value: "name", label: "Name" },
  { value: "size", label: "Size" },
  { value: "recent", label: "Recent" },
];

const isFileSort = (value: unknown): value is FileSort =>
  value === "name" || value === "size" || value === "recent";

/** The saved per-project choices; anything unreadable reads as no choices. */
export function parseFileSorts(raw: string | null | undefined): Record<string, FileSort> {
  if (!raw) return {};
  try {
    const parsed: unknown = JSON.parse(raw);
    if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) return {};
    const sorts: Record<string, FileSort> = {};
    for (const [projectId, sort] of Object.entries(parsed))
      if (isFileSort(sort)) sorts[projectId] = sort;
    return sorts;
  } catch {
    return {};
  }
}

export function serializeFileSorts(sorts: Record<string, FileSort>): string {
  return JSON.stringify(sorts);
}

const byName = (a: FileEntry, b: FileEntry) =>
  a.name.localeCompare(b.name, undefined, { numeric: true, sensitivity: "base" });

// A missing or nonsensical size reads as unknown, below even an empty file.
const readableSize = (entry: FileEntry): number =>
  entry.size != null && Number.isFinite(entry.size) && entry.size >= 0 ? entry.size : -1;

const changedAt = (entry: FileEntry): number | null => {
  if (!entry.modified_at) return null;
  const at = Date.parse(entry.modified_at);
  return Number.isNaN(at) ? null : at;
};

/** Whether any loaded entry carries a change time (older daemons report none). */
export const hasChangeTimes = (entries: readonly FileEntry[]) =>
  entries.some((entry) => changedAt(entry) !== null);

/**
 * One folder's entries in the chosen order. Folders stay grouped first;
 * a missing or nonsensical size, or a missing change time, sorts last
 * within its group, never as zero or epoch. Recency with no change times
 * at all degrades to name order.
 */
export function sortFileEntries(entries: readonly FileEntry[], sort: FileSort): FileEntry[] {
  const effective = sort === "recent" && !hasChangeTimes(entries) ? "name" : sort;
  return [...entries].sort((a, b) => {
    const folder = Number(b.kind === "directory") - Number(a.kind === "directory");
    if (folder) return folder;
    if (effective === "size") {
      const size = readableSize(b) - readableSize(a);
      if (size) return size;
    } else if (effective === "recent") {
      const recent = (changedAt(b) ?? -Infinity) - (changedAt(a) ?? -Infinity);
      if (recent) return recent;
    }
    return byName(a, b);
  });
}

/**
 * A quiet relative change date: today or yesterday with the time, then day
 * and month, then the full date. Missing or unreadable times render absent.
 */
export function formatChangedAt(
  modifiedAt: string | null | undefined,
  now: Date = new Date(),
): string | null {
  if (!modifiedAt) return null;
  const at = new Date(modifiedAt);
  if (Number.isNaN(at.getTime())) return null;
  const day = (date: Date) => new Date(date.getFullYear(), date.getMonth(), date.getDate()).getTime();
  const days = Math.round((day(now) - day(at)) / 86_400_000);
  const time = at.toLocaleTimeString(undefined, { hour: "numeric", minute: "2-digit" });
  if (days === 0) return `Today ${time}`;
  if (days === 1) return `Yesterday ${time}`;
  if (at.getFullYear() === now.getFullYear())
    return at.toLocaleDateString(undefined, { day: "numeric", month: "short" });
  return at.toLocaleDateString(undefined, { day: "numeric", month: "short", year: "numeric" });
}
