// Worktrees in Storage (#1071): wording and arithmetic the desktop section shares with its tests. The daemon
// decides what is safe; this only groups, totals and words it.
import type { StorageWorktree, StorageWorktreesFreeResult, WorktreeHealth } from "./types.ts";
import { STORAGE_WORKTREES_FEATURE } from "./types.ts";

export const supportsStorageWorktrees = (features: readonly string[] | undefined | null): boolean =>
  (features ?? []).includes(STORAGE_WORKTREES_FEATURE);

/** Short status words, one per health. */
export const HEALTH_LABEL: Record<WorktreeHealth, string> = {
  safe: "Can be freed",
  in_use: "In use",
  dirty: "Uncommitted changes",
  unmerged: "Not merged",
  ignored_files: "Other ignored files",
  new: "New",
  missing: "Folder gone",
  blocked: "Kept",
};

export interface WorktreeGroup {
  projectId: string;
  projectName: string;
  worktrees: StorageWorktree[];
  /** Sum of the measured estimates; unmeasured rows add nothing. */
  bytes: number;
  safeBytes: number;
  /** Rows still waiting for a measurement. */
  unmeasured: number;
}

/** Rows grouped by project, in the daemon's order (project name, then path). */
export function groupWorktrees(rows: readonly StorageWorktree[]): WorktreeGroup[] {
  const groups = new Map<string, WorktreeGroup>();
  for (const row of rows) {
    let group = groups.get(row.project_id);
    if (!group) {
      group = { projectId: row.project_id, projectName: row.project_name, worktrees: [], bytes: 0, safeBytes: 0, unmeasured: 0 };
      groups.set(row.project_id, group);
    }
    group.worktrees.push(row);
    if (row.estimated_bytes == null) group.unmeasured++;
    else {
      group.bytes += row.estimated_bytes;
      if (row.health === "safe") group.safeBytes += row.estimated_bytes;
    }
  }
  return [...groups.values()];
}

/** The rows free-up would remove from this view. */
export const safeWorktrees = (rows: readonly StorageWorktree[]): StorageWorktree[] => rows.filter((row) => row.health === "safe");

/** "3 worktrees · about 4.2 GB", with a note while some are still being measured. */
export function totalLine(rows: readonly StorageWorktree[], format: (bytes: number) => string): string {
  const count = rows.length === 1 ? "1 worktree" : `${rows.length} worktrees`;
  const measured = rows.filter((row) => row.estimated_bytes != null);
  if (measured.length === 0) return rows.length ? `${count} · measuring` : "No worktrees";
  const bytes = measured.reduce((sum, row) => sum + (row.estimated_bytes ?? 0), 0);
  return `${count} · about ${format(bytes)}${measured.length < rows.length ? ", still measuring" : ""}`;
}

/** The free-up button: "Free up 2 worktrees" or "Free up 1 worktree". */
export function freeUpLabel(count: number): string {
  return count === 1 ? "Free up 1 worktree" : `Free up ${count} worktrees`;
}

/** Confirmation body. Names the one thing removal loses that Koko doesn't keep: ignored build output. */
export function freeUpBody(rows: readonly StorageWorktree[], scope: string, format: (bytes: number) => string): string {
  const bytes = rows.reduce((sum, row) => sum + (row.estimated_bytes ?? 0), 0);
  const size = bytes > 0 ? `, about ${format(bytes)}` : "";
  return `Removes ${rows.length === 1 ? "1 checkout" : `${rows.length} checkouts`} in ${scope}${size}. `
    + "Build output inside them, like node_modules or target, goes with them. "
    + "Branches and conversations stay, and each worktree is checked again just before removal.";
}

/** After free-up: "Freed 2 worktrees, about 1.1 GB. Kept 1: it has uncommitted changes." */
export function freeUpOutcome(result: StorageWorktreesFreeResult, format: (bytes: number) => string): string {
  const removed = result.removed.length;
  const bytes = result.removed.reduce((sum, row) => sum + (row.estimated_bytes ?? 0), 0);
  const kept = result.kept ?? [];
  const parts: string[] = [];
  if (removed) parts.push(`Freed ${removed === 1 ? "1 worktree" : `${removed} worktrees`}${bytes > 0 ? `, about ${format(bytes)}` : ""}.`);
  if (kept.length === 1) parts.push(`Kept 1 that changed since the list: ${kept[0].reason}`);
  else if (kept.length > 1) parts.push(`Kept ${kept.length} that changed since the list.`);
  return parts.join(" ") || "Nothing to free.";
}

/** The row's second line: status and why, then who used it. */
export function worktreeDetail(row: StorageWorktree): string {
  const why = row.reasons?.length ? `${HEALTH_LABEL[row.health]}: ${row.reasons.join(" ")}` : HEALTH_LABEL[row.health];
  const used = row.threads.map((thread) => thread.archived ? `${thread.title} (archived)` : thread.title).join(", ");
  return used ? `${why} Used by ${used}.`.replace(/([^.!?:]) Used by/, "$1. Used by") : why;
}
