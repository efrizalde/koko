// Citation chips for the mobile composer (#39), kept free of runtime imports
// so the model is unit-testable: a long-pressed message becomes a chip held
// above the composer (not pasted text), with its source, an editable
// comment, and a way back to the passage. On send each chip serializes the
// same way the desktop chip does: attributed and blockquoted, the comment
// after it in the user's own voice, so quoted material cannot pass as a
// fresh instruction. Chips live in this store keyed by thread id (or "new"
// for the new-chat composer), so they survive the composer remounting and
// navigating away and back, like the rest of the draft.
import { MAX_QUOTE_CHARS, serializeQuoteText, type QuoteRole } from "../../../../packages/koko-client/src/quoteText.ts";

export type { QuoteRole };

/** Chips one draft may hold, matching the desktop composer. */
export const MAX_QUOTE_CHIPS = 8;

export interface QuoteChip {
  id: string;
  text: string;
  role: QuoteRole;
  /** The message ran past `MAX_QUOTE_CHARS` and was cut. */
  truncated: boolean;
  sourceThreadId: string;
  /** The source message's sequence in its thread. */
  sourceSeq: number;
  /** Canonical message and turn ids, so tapping the chip jumps back to it. */
  sourceMessageId: string;
  sourceTurnId: string;
  /** The user's own words about this quote; sent after it, outside the blockquote. */
  comment: string;
}

export interface QuoteSource {
  threadId: string;
  seq: number;
  messageId: string;
  turnId: string;
  role: QuoteRole;
}

/** A message as a chip: capped, source kept, no comment yet. Null when there is nothing to quote. */
export function makeQuoteChip(selected: string, source: QuoteSource): QuoteChip | null {
  const trimmed = selected.trim();
  if (!trimmed) return null;
  const truncated = trimmed.length > MAX_QUOTE_CHARS;
  return {
    id: `${source.threadId}:${source.messageId}`,
    text: truncated ? trimmed.slice(0, MAX_QUOTE_CHARS).trimEnd() : trimmed,
    role: source.role,
    truncated,
    sourceThreadId: source.threadId,
    sourceSeq: source.seq,
    sourceMessageId: source.messageId,
    sourceTurnId: source.turnId,
    comment: "",
  };
}

export type AddQuoteResult = "added" | "duplicate" | "full";

/** Add a chip; quoting the same message again keeps the held chip (and its comment). */
export function addQuoteChip(list: readonly QuoteChip[], chip: QuoteChip): { list: QuoteChip[]; result: AddQuoteResult } {
  if (list.some((held) => held.id === chip.id)) return { list: [...list], result: "duplicate" };
  if (list.length >= MAX_QUOTE_CHIPS) return { list: [...list], result: "full" };
  return { list: [...list, chip], result: "added" };
}

/** The chip's source line: whose message, and whether it was cut. */
export function quoteChipLabel(chip: QuoteChip): string {
  const whose = chip.role === "user" ? "Your message" : "Assistant reply";
  return chip.truncated ? `${whose} · truncated` : whose;
}

/** The chip's one-line face: the quote's first line, clipped. */
export function quoteChipPreview(text: string, width = 64): string {
  const line = text.split("\n").find((part) => part.trim())?.trim() ?? "";
  return line.length > width ? `${line.slice(0, width - 1)}…` : line;
}

/** One chip as it is sent: the attributed blockquote, then the comment in the user's voice. */
export function serializeQuoteChip(chip: QuoteChip): string {
  const quoted = serializeQuoteText(chip.text, chip.role);
  // serializeQuoteText re-derives truncation from length; a chip already cut
  // to the cap must still say so.
  const head = chip.truncated && !quoted.includes("(selection truncated)")
    ? quoted.replace(/^(Quoting) (the|my)/, "$1 part of $2").replace(/^([^:\n]*):/, "$1 (selection truncated):")
    : quoted;
  return chip.comment.trim() ? `${head}\n\n${chip.comment.trim()}` : head;
}

/** Every chip as one attributed block ahead of the user's own words, or "" when there are none. */
export function serializeQuoteChips(chips: readonly QuoteChip[]): string {
  return chips.map(serializeQuoteChip).join("\n\n");
}

// ---- the per-draft store ----

const chipsByKey = new Map<string, QuoteChip[]>();
const noChips: QuoteChip[] = [];
const listeners = new Set<() => void>();

function publish(key: string, list: QuoteChip[]) {
  if (list.length) chipsByKey.set(key, list);
  else chipsByKey.delete(key);
  for (const listener of listeners) listener();
}

export function subscribeQuoteChips(listener: () => void): () => void {
  listeners.add(listener);
  return () => listeners.delete(listener);
}

export function quoteChipsFor(key: string): QuoteChip[] {
  return chipsByKey.get(key) ?? noChips;
}

/** Quote a message into a draft; the result says whether a chip landed, was already held, or the draft is full. */
export function addQuoteToDraft(key: string, chip: QuoteChip): AddQuoteResult {
  const { list, result } = addQuoteChip(quoteChipsFor(key), chip);
  if (result === "added") publish(key, list);
  return result;
}

export function setQuoteChipComment(key: string, id: string, comment: string) {
  publish(key, quoteChipsFor(key).map((chip) => (chip.id === id ? { ...chip, comment } : chip)));
}

export function removeQuoteChip(key: string, id: string) {
  publish(key, quoteChipsFor(key).filter((chip) => chip.id !== id));
}

/** Take a draft's chips for sending (or restore them after a failed send). */
export function takeQuoteChips(key: string): QuoteChip[] {
  const held = quoteChipsFor(key);
  if (held.length) publish(key, []);
  return held;
}

export function restoreQuoteChips(key: string, chips: readonly QuoteChip[]) {
  if (!chips.length) return;
  const held = quoteChipsFor(key);
  publish(key, [...chips.filter((chip) => !held.some((other) => other.id === chip.id)), ...held].slice(0, MAX_QUOTE_CHIPS));
}
