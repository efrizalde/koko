// Find in thread: the pure parts. The daemon (`threads.find`) searches the
// whole stored history on the thread's own machine and returns one page plus
// the honest total; these helpers label hits, step through them, and say
// which visible row holds a hit or which fold must open first. Kept free of
// runtime imports so it is unit-testable, like `pinsModel`.
import type { ThreadFindHit } from "./protocol";
import type { TurnRow } from "./turnRows";

/** Hits per daemon page; more load by offset while the total says they exist. */
export const FIND_PAGE = 50;

/** Result rows drawn at once; more reveal (or load) on demand. */
export const FIND_RENDER_PAGE = 50;

export type FindStatus = "idle" | "searching" | "done" | "failed";

/** Who wrote the hit, in the words the results list shows. */
export function findRoleLabel(hit: ThreadFindHit): string {
  if (hit.role === "user") return "You";
  if (hit.part === "reasoning") return "Reply · reasoning";
  if (hit.part === "tool_input") return "Tool input";
  if (hit.part === "tool_output") return "Tool result";
  return hit.role === "tool" ? "Tool" : "Reply";
}

/** A hit's stable identity across pages. */
export const findHitKey = (hit: ThreadFindHit) =>
  `${hit.seq}:${hit.part}:${hit.item_id}:${hit.offset}`;

/**
 * Where the selected hit sits after the results refresh under it, as when
 * streaming adds matches or older history loads: the same message stays
 * selected and only its position moves. A selection that vanished clears
 * to no selection, so the count and highlight never claim a hit the
 * transcript did not jump to; the next step lands on the first result.
 */
export function findPreservedIndex(
  previous: readonly ThreadFindHit[],
  index: number,
  next: readonly ThreadFindHit[],
): number {
  if (index < 0 || !next.length) return -1;
  const selected = previous[index];
  const at = selected ? next.findIndex((hit) => findHitKey(hit) === findHitKey(selected)) : -1;
  return at;
}

/** The next (or previous) hit, wrapping around. `index` -1 is before the first. */
export function findStepIndex(index: number, count: number, backwards: boolean): number {
  if (count <= 0) return -1;
  if (index < 0) return backwards ? count - 1 : 0;
  return (index + (backwards ? count - 1 : 1)) % count;
}

/**
 * The count line: honest about the whole history, never just the page.
 * "3 of 41" once a hit is picked, "41 matches" before, "No matches" for a
 * finished empty search. A failure is the caller's line, not a count.
 */
export function findCountLabel(state: {
  status: FindStatus;
  index: number;
  loaded: number;
  total: number | null;
  truncated: boolean;
}): string {
  if (state.status === "searching") return "Searching…";
  if (state.status !== "done") return "";
  if (!state.loaded) return "No matches";
  const total = state.total ?? state.loaded;
  const more = state.total == null && state.truncated ? "+" : "";
  if (state.index >= 0) return `${state.index + 1} of ${total}${more}`;
  return total === 1 && !more ? "1 match" : `${total}${more} matches`;
}

/** Whether a transcript block is the row a hit points at. */
function blockMatchesHit(
  block: Extract<TurnRow, { kind: "block" }>["block"],
  hit: ThreadFindHit,
): boolean {
  if (block.seq === hit.seq) return true;
  if (block.kind === "user") return block.id === hit.item_id;
  if (block.kind === "assistant") return block.messageId === hit.item_id;
  if (block.kind === "tool") return block.call.id === hit.item_id;
  return false;
}

const turnMatches = (rowTurnId: string, hit: ThreadFindHit) =>
  !!hit.turn_id && (rowTurnId === hit.turn_id || rowTurnId.startsWith(`${hit.turn_id}@`) || rowTurnId.startsWith(`${hit.turn_id}:`));

/**
 * The visible row holding a hit, or -1 while it is still in unloaded history
 * or inside a fold. A hit inside a subagent group has no block row of its
 * own on this screen, so its group's row is the landing row once expanded.
 */
export function findRowIndex(rows: readonly TurnRow[], hit: ThreadFindHit): number {
  const blockAt = rows.findIndex((row) => row.kind === "block" && blockMatchesHit(row.block, hit));
  if (blockAt >= 0) return blockAt;
  // A hit whose block the density projection drops, or one inside a
  // subagent group, lands on its opened fold: the visible row containing it.
  return rows.findIndex(
    (row) => (row.kind === "agents" || row.kind === "work") && row.expanded && turnMatches(row.turnId, hit),
  );
}

/**
 * Folded work or agent groups that hide a hit: expand these before scrolling.
 * Empty when the hit's row is already visible or its history is not loaded.
 */
export function findExpandTurnIds(rows: readonly TurnRow[], hit: ThreadFindHit): string[] {
  if (findRowIndex(rows, hit) >= 0) return [];
  return rows.flatMap((row) =>
    (row.kind === "work" || row.kind === "agents") && !row.expanded && turnMatches(row.turnId, hit)
      ? [row.turnId]
      : [],
  );
}

/** Whether a hit may sit in the skipped middle of a turn: paging fills it. */
export function findInGap(rows: readonly TurnRow[], hit: ThreadFindHit): boolean {
  return findRowIndex(rows, hit) < 0 && rows.some((row) => row.kind === "gap" && turnMatches(row.turnId, hit));
}
