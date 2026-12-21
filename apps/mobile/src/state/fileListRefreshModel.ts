// When the mobile file list catches up: returning to it rereads the root
// and the folders still expanded on screen, but only when the last read of
// a folder started more than a few seconds ago, so a quick round trip to a
// preview sends no extra request. An empty folder rereads too, so a first
// file created meanwhile appears.
import type { FileEntry } from "./protocol";

/** A folder read started within this window is fresh enough to keep. */
export const FILE_LIST_STALE_MS = 5_000;

/**
 * The folders due a reread: the root plus every expanded folder, minus the
 * ones whose last read started inside the freshness window. A folder never
 * read is always due.
 */
export function fileFolderStale(
  path: string,
  lastStartedAt: ReadonlyMap<string, number>,
  now: number,
  staleMs: number = FILE_LIST_STALE_MS,
): boolean {
  const started = lastStartedAt.get(path);
  return started === undefined || now - started > staleMs;
}

export function staleFileFolders(
  expanded: ReadonlySet<string>,
  lastStartedAt: ReadonlyMap<string, number>,
  now: number,
  staleMs: number = FILE_LIST_STALE_MS,
): string[] {
  return ["", ...expanded].filter((path) =>
    fileFolderStale(path, lastStartedAt, now, staleMs),
  );
}

/**
 * The expanded folders still reachable from the root listing: a folder
 * deleted or renamed meanwhile, or hidden under a collapsed parent, is not
 * reread, so its absence never surfaces as a reread error.
 */
export function reachableExpandedFolders(
  folders: Readonly<Record<string, FileEntry[]>>,
  expanded: ReadonlySet<string>,
): Set<string> {
  const reachable = new Set<string>();
  const queue = [""];
  while (queue.length) {
    const path = queue.pop()!;
    for (const entry of folders[path] ?? []) {
      if (
        entry.kind !== "directory" ||
        !expanded.has(entry.path) ||
        reachable.has(entry.path)
      )
        continue;
      reachable.add(entry.path);
      queue.push(entry.path);
    }
  }
  return reachable;
}
