// Reading-position model (#397), kept free of runtime imports so it is
// unit-testable: where a reader left a thread, whether returning restores
// that place or lands at the tail, and which scroll samples may flip the
// list into follow-to-bottom.

/** Saved positions kept per account/machine scope; the oldest go first. */
export const READING_POSITION_LIMIT = 50;
/** Distance from the end that still counts as reading the tail. */
export const TAIL_THRESHOLD = 24;

export interface ReadingPosition {
  /** Key of the topmost visible row when the reader left. */
  anchorKey: string;
  /** Turn the anchor belongs to, so folded work can be reopened for it. */
  anchorTurnId?: string;
  /** The user message (question) of the anchor's turn, when loaded. */
  contextKey?: string;
  /** Neighbouring rows, so a deleted anchor falls back nearby, not to the tail. */
  prevKey?: string;
  nextKey?: string;
  /** Pixels the viewport top sat inside the anchor row. */
  offset: number;
  /** The same place as a fraction of the anchor row's height (0..1). */
  fraction: number;
  /** Thread tail when saved: last event seq and last row key. */
  tailSeq: number;
  tailKey: string;
  savedAt: number;
}

export type ScrollSample = "at-tail" | "away" | "unscrollable";

/**
 * Judge one scroll sample. A list that fits its viewport (a short thread, a
 * grown viewport, content that shrank under the reader) is "unscrollable":
 * such a late sample must never flip a reader who scrolled up into
 * follow-to-bottom, nor clear the place they are reading.
 */
export function scrollSample(geometry: {
  offsetY: number;
  contentHeight: number;
  viewportHeight: number;
}): ScrollSample {
  const { offsetY, contentHeight, viewportHeight } = geometry;
  if (!(contentHeight > viewportHeight + TAIL_THRESHOLD)) return "unscrollable";
  return contentHeight - offsetY - viewportHeight < TAIL_THRESHOLD
    ? "at-tail"
    : "away";
}

export type RestorePlan =
  | { kind: "tail"; reason: "none" | "tail-changed" | "anchor-gone" }
  | { kind: "page"; key: string }
  | {
      kind: "anchor";
      key: string;
      offset: number;
      fraction: number;
      /** The question being read, after any fallback for a deleted anchor. */
      contextKey?: string;
      /** The anchor row itself was deleted; `key` is its nearest survivor. */
      fellBack: boolean;
    };

/**
 * Decide where returning to a thread lands. Restore only when the reader had
 * scrolled away and the tail is exactly as they left it; new content (a new
 * tail row, or any later event) lands at the tail as before. An anchor still
 * in unloaded history asks for another page; an anchor deleted since falls
 * back to its nearest surviving neighbour or its question, never somewhere
 * unrelated.
 */
export function planRestore(
  saved: ReadingPosition | null | undefined,
  current: {
    tailSeq: number;
    tailKey: string;
    rowKeys: readonly string[];
    hasEarlier: boolean;
  },
): RestorePlan {
  if (!saved) return { kind: "tail", reason: "none" };
  if (saved.tailSeq !== current.tailSeq || saved.tailKey !== current.tailKey)
    return { kind: "tail", reason: "tail-changed" };
  const keys = new Set(current.rowKeys);
  if (keys.has(saved.anchorKey))
    return {
      kind: "anchor",
      key: saved.anchorKey,
      offset: saved.offset,
      fraction: saved.fraction,
      contextKey: saved.contextKey,
      fellBack: false,
    };
  if (current.hasEarlier) return { kind: "page", key: saved.anchorKey };
  const fallback = [saved.nextKey, saved.prevKey, saved.contextKey].find(
    (key) => key !== undefined && keys.has(key),
  );
  if (!fallback) return { kind: "tail", reason: "anchor-gone" };
  return {
    kind: "anchor",
    key: fallback,
    offset: 0,
    fraction: 0,
    contextKey: saved.contextKey && keys.has(saved.contextKey)
      ? saved.contextKey
      : fallback,
    fellBack: true,
  };
}

/** Pixels into the anchor row to restore, scaled to its current height. */
export function restoreOffset(
  plan: { offset: number; fraction: number },
  rowHeight: number | undefined,
): number {
  if (rowHeight !== undefined && rowHeight > 0)
    return Math.min(Math.max(plan.fraction, 0), 1) * rowHeight;
  return Math.max(0, plan.offset);
}

/** Keep the most recent positions, evicting the oldest past the bound. */
export function boundPositions(
  positions: Record<string, ReadingPosition>,
  limit = READING_POSITION_LIMIT,
): Record<string, ReadingPosition> {
  const entries = Object.entries(positions);
  if (entries.length <= limit) return positions;
  entries.sort((a, b) => b[1].savedAt - a[1].savedAt);
  return Object.fromEntries(entries.slice(0, limit));
}

const isRecord = (value: unknown): value is Record<string, unknown> =>
  !!value && typeof value === "object" && !Array.isArray(value);
const isKey = (value: unknown): value is string =>
  typeof value === "string" && value.length > 0 && value.length <= 512;
const isFinite = (value: unknown): value is number =>
  typeof value === "number" && Number.isFinite(value);

/** Parse a stored position, dropping anything malformed rather than guessing. */
export function parsePosition(value: unknown): ReadingPosition | null {
  if (!isRecord(value)) return null;
  if (!isKey(value.anchorKey) || !isKey(value.tailKey)) return null;
  if (!isFinite(value.offset) || !isFinite(value.fraction)) return null;
  if (!isFinite(value.tailSeq) || !isFinite(value.savedAt)) return null;
  const optional = (key: unknown) => (isKey(key) ? key : undefined);
  return {
    anchorKey: value.anchorKey,
    anchorTurnId: optional(value.anchorTurnId),
    contextKey: optional(value.contextKey),
    prevKey: optional(value.prevKey),
    nextKey: optional(value.nextKey),
    offset: Math.max(0, value.offset),
    fraction: Math.min(1, Math.max(0, value.fraction)),
    tailSeq: value.tailSeq,
    tailKey: value.tailKey,
    savedAt: value.savedAt,
  };
}

export function parsePositions(value: unknown): Record<string, ReadingPosition> {
  if (!isRecord(value)) return {};
  const positions: Record<string, ReadingPosition> = {};
  for (const [threadId, raw] of Object.entries(value)) {
    const position = parsePosition(raw);
    if (position && isKey(threadId)) positions[threadId] = position;
  }
  return boundPositions(positions);
}
