// A list read that started before a change can return after the change was
// confirmed (a live event, a change notice, or the write's own answer) and
// put the row back where it was. The read stays the truth for existence,
// ordering, and every other field; only the confirmed position of a row the
// read still lists is replayed over it, so a deleted row is never brought
// back. Callers also schedule one follow-up read for the change itself, so
// fields this does not replay (a new title, say) still land without waiting
// for another event.
import type { Project, Schedule, Thread } from "./types.ts";

/** The fields that decide which group a thread row sits in. */
const THREAD_POSITION = [
  "project_id",
  "coordinator_project_id",
  "pinned",
  "older_at",
  "keep_out_of_older",
  "snoozed_until",
  "snoozed_indefinitely",
  "snooze_woke_at",
] as const;

/** What a list row shows; a change to any of these during a read needs the follow-up read. */
const THREAD_VISIBLE = ["title", "status", "problem", "tags", ...THREAD_POSITION] as const;

const same = (a: unknown, b: unknown) =>
  a === b || (Array.isArray(a) && Array.isArray(b) && a.length === b.length && a.every((value, at) => value === b[at]));

/**
 * Whether `after` changes anything a thread list shows, next to `before`
 * (a row that was not listed counts as a change). Steady progress during a
 * turn (a newer `last_seq` and `updated_at` alone) is not a change, so a
 * busy agent never keeps a list re-reading itself.
 */
export function threadListChanged(before: Thread | undefined, after: Thread): boolean {
  if (!before) return true;
  return THREAD_VISIBLE.some((field) => !same(before[field], after[field]));
}

/**
 * Replay confirmed thread positions over a list read. A confirmed row only
 * speaks for a row the read still lists, and only when it is at least as new
 * as the read's copy; `archived` ids leave the read the same way (the
 * follow-up read is what settles existence for good). Returns `rows` itself
 * when nothing replays.
 */
export function replayThreadPositions<T extends Thread>(
  rows: readonly T[],
  confirmed: Iterable<Thread>,
  archived: Iterable<string> = [],
): T[] {
  const byId = new Map<string, Thread>();
  for (const thread of confirmed) byId.set(thread.id, thread);
  const gone = new Set(archived);
  if (!byId.size && !gone.size) return rows as T[];
  let changed = false;
  const next: T[] = [];
  for (const row of rows) {
    const confirmedRow = byId.get(row.id);
    if (gone.has(row.id) && (!confirmedRow || confirmedRow.last_seq >= row.last_seq)) {
      changed = true;
      continue;
    }
    if (!confirmedRow || confirmedRow.last_seq < row.last_seq) {
      next.push(row);
      continue;
    }
    let replayed = row;
    for (const field of THREAD_POSITION) {
      if (!same(row[field], confirmedRow[field])) {
        if (replayed === row) replayed = { ...row };
        (replayed as Record<string, unknown>)[field] = confirmedRow[field];
      }
    }
    if (replayed !== row) changed = true;
    next.push(replayed);
  }
  return changed ? next : (rows as T[]);
}

/** Replay a confirmed project position (its space) over a list read, the same way. */
export function replayProjectPositions(rows: readonly Project[], confirmed: Iterable<Project>): Project[] {
  const byId = new Map<string, Project>();
  for (const project of confirmed) byId.set(project.id, project);
  if (!byId.size) return rows as Project[];
  let changed = false;
  const next = rows.map((row) => {
    const confirmedRow = byId.get(row.id);
    if (!confirmedRow || (confirmedRow.space_id ?? null) === (row.space_id ?? null)) return row;
    changed = true;
    return { ...row, space_id: confirmedRow.space_id ?? null };
  });
  return changed ? next : (rows as Project[]);
}

/**
 * Replay confirmed schedule positions over one keeper's list read: a schedule
 * confirmed gone from this keeper (deleted, or moved to another machine)
 * leaves the read, and a schedule the read still lists takes its confirmed
 * project and keeper. A confirmed schedule the read does not list is not
 * added back; the follow-up read lists it if it is really there.
 */
export function replaySchedulePositions(
  rows: readonly Schedule[],
  confirmed: Iterable<Schedule>,
  gone: Iterable<string> = [],
): Schedule[] {
  const byId = new Map<string, Schedule>();
  for (const schedule of confirmed) byId.set(schedule.id, schedule);
  const dropped = new Set(gone);
  if (!byId.size && !dropped.size) return rows as Schedule[];
  let changed = false;
  const next: Schedule[] = [];
  for (const row of rows) {
    if (dropped.has(row.id)) {
      changed = true;
      continue;
    }
    const confirmedRow = byId.get(row.id);
    if (!confirmedRow || confirmedRow.updated_at < row.updated_at) {
      next.push(row);
      continue;
    }
    if (confirmedRow.project_id === row.project_id && (confirmedRow.home_machine_id ?? "") === (row.home_machine_id ?? "")) {
      next.push(row);
      continue;
    }
    changed = true;
    next.push({ ...row, project_id: confirmedRow.project_id, home_machine_id: confirmedRow.home_machine_id });
  }
  return changed ? next : (rows as Schedule[]);
}
