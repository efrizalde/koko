// Find in thread: the pure parts. The daemon (`threads.find`) searches the
// whole stored history on the thread's own machine and returns one page plus
// the honest total; these helpers label hits, step through them, and say
// which visible row holds a hit or which fold must open first. Kept free of
// native imports so it is unit-testable, like `pinsModel`.
import { graphemePrefix } from "../../../../packages/koko-client/src/text.ts";
import type { ContentPart } from "../../../../packages/koko-client/src/types.ts";
import type { QueuedMessage, ThreadFindHit, ThreadMessageRecord } from "./protocol";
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

/** One sent message in the jump list: a user row already loaded on the phone. */
export interface SentEntry {
  id: string;
  /** Index of its transcript row, for the jump and the nearest mark. */
  rowIndex: number;
  at: string;
  preview: string;
  /** Who sent it, in plain words: You, a schedule, another thread, Koko. */
  source: string;
  /** The person's own message, as opposed to one sent into the thread. */
  mine: boolean;
  /** Not in the transcript yet: queued behind a turn, or held for review. */
  pending?: "queued" | "held";
}

const previewOf = (parts: readonly ContentPart[]): string => {
  const bits: string[] = [];
  for (const part of parts) {
    if (part.type === "text") bits.push(part.text);
    else if (part.type === "thread_message") bits.push(part.body);
    else if (part.type === "attachment") bits.push(part.name);
    else if (part.type === "image" || part.type === "media") bits.push("Image");
    else if (part.type === "file_mention") bits.push(part.path);
    else if (part.type === "skill") bits.push(`$${part.name}`);
  }
  return graphemePrefix(bits.join(" ").replace(/\s+/g, " ").trim(), 160);
};

/**
 * The sent-message jump list from the loaded rows, oldest first. Source comes
 * from the stored parts only: a schedule row, a message from another thread,
 * agent results, or Koko's own row. Everything else is the person's.
 */
export function sentEntries(rows: readonly TurnRow[]): SentEntry[] {
  const entries: SentEntry[] = [];
  rows.forEach((row, rowIndex) => {
    if (row.kind !== "block" || row.block.kind !== "user") return;
    const block = row.block;
    const { source, mine, preview } = describeSent(block.message.parts, block.steered);
    entries.push({ id: block.id, rowIndex, at: block.at, preview, source, mine });
  });
  return entries;
}

/** Source, ownership, and preview for one sent message's stored parts. */
function describeSent(parts: readonly ContentPart[], steered = false) {
  const schedule = parts.find((p) => p.type === "system_row" && p.kind === "schedule");
  const fromThread = parts.find((p) => p.type === "thread_message");
  const systemRow = parts.find((p) => p.type === "system_row");
  const agentResults = parts.some((p) => p.type === "agent_results");
  let source = steered ? "You · steered" : "You";
  let mine = true;
  // A blank stored label still names its source; whitespace alone must not
  // leave the row with an empty source line.
  if (schedule?.type === "system_row") { source = schedule.text.trim() || "Schedule"; mine = false; }
  else if (fromThread?.type === "thread_message") {
    const fromTitle = fromThread.from_title.trim();
    source = fromTitle ? `From ${fromTitle}` : "From another thread";
    mine = false;
  } else if (agentResults) { source = "Agent results"; mine = false; }
  else if (systemRow?.type === "system_row" && !parts.some((p) => p.type === "text")) {
    source = systemRow.text.trim() || "Koko"; mine = false;
  }
  // No previewable parts means no preview line. Falling back to the
  // source would repeat the meta row word for word under it.
  const rawPreview = previewOf(parts);
  return { source, mine, preview: rawPreview === source ? "" : rawPreview };
}

/**
 * Sends that have not landed in the transcript yet, after the loaded list:
 * follow-ups queued behind a turn, then messages held for review. They have
 * no transcript row to jump to, so the panel routes their tap to the queue
 * sheet or the held bubbles at the transcript end instead.
 */
export function pendingSentEntries(
  queued: readonly QueuedMessage[],
  held: readonly ThreadMessageRecord[],
  senderName: (message: ThreadMessageRecord) => string,
): SentEntry[] {
  const entries: SentEntry[] = queued.map((item) => {
    const { source, mine, preview } = describeSent(item.message.parts);
    const state = item.paused ? "queued · paused" : "queued";
    return {
      id: `queued:${item.id}`, rowIndex: -1, at: "", preview, mine,
      source: `${source} · ${state}`, pending: "queued" as const,
    };
  });
  for (const message of held) {
    const preview = graphemePrefix(message.body.replace(/\s+/g, " ").trim(), 160);
    entries.push({
      id: `held:${message.id}`, rowIndex: -1, at: message.created_at, preview,
      source: `${senderName(message)} · waiting for you`, mine: false, pending: "held",
    });
  }
  return entries;
}

/** The entry nearest the reading place: the last at or above it, else the first. */
export function nearestSentId(entries: readonly SentEntry[], topRowIndex: number): string | null {
  let nearest: SentEntry | null = null;
  for (const entry of entries) {
    if (entry.rowIndex <= topRowIndex) nearest = entry;
    else break;
  }
  return (nearest ?? entries[0])?.id ?? null;
}

/** Which sent messages the jump list shows. */
export type SentFilter = "all" | "mine";

/** The empty jump list line, naming the filter that came up empty. */
export const sentEmptyLabel = (filter: SentFilter): string =>
  filter === "mine" ? "No messages from you yet." : "No sent messages yet.";

/**
 * A row's date, as short as honesty allows: nothing for today, no year
 * within this year, the year only when it differs. Keeps the meta row
 * from squeezing the source label on narrow phones.
 */
export function findDateLabel(at: string | undefined, now: Date = new Date()): string {
  if (!at) return "";
  const date = new Date(at);
  if (Number.isNaN(date.getTime())) return "";
  if (date.toDateString() === now.toDateString()) return "";
  return date.toLocaleDateString(undefined, {
    month: "short",
    day: "numeric",
    ...(date.getFullYear() === now.getFullYear() ? {} : { year: "numeric" as const }),
  });
}
