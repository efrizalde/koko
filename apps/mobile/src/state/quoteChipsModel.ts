// Citation chips for the mobile composer (#39), kept free of runtime imports
// so the model is unit-testable: a long-pressed message, or a selected part
// of one, becomes a chip held
// above the composer (not pasted text), with its source, an editable
// comment, and a way back to the passage. On send each chip serializes the
// same way the desktop chip does: attributed and blockquoted, the comment
// after it in the user's own voice, so quoted material cannot pass as a
// fresh instruction. Chips live in this store keyed by thread id (or "new"
// for the new-chat composer), so they survive the composer remounting and
// navigating away and back, like the rest of the draft. The store also
// carries the versioned on-device format (`quoteChips.ts` owns the file),
// so unsent chips and their comments survive the app restarting too.
import { capQuoteChars, MAX_QUOTE_CHARS, serializeQuoteText, type QuoteRole } from "../../../../packages/koko-client/src/quoteText.ts";
import { clipGraphemesWithin } from "../../../../packages/koko-client/src/text.ts";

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
  /**
   * The source thread's project when it was quoted, when known. It tells a
   * deleted source apart from one merely paged out of the thread list, so
   * only a truly gone source loses its jump back.
   */
  sourceProjectId?: string;
  /** The user's own words about this quote; sent after it, outside the blockquote. */
  comment: string;
}

export interface QuoteSource {
  threadId: string;
  seq: number;
  messageId: string;
  turnId: string;
  role: QuoteRole;
  projectId?: string;
}

/**
 * The part of a message a selection covers, or "" when it covers nothing
 * quotable. Bounds may arrive reversed or past the text (a streaming reply
 * can shrink under a held selection); both clamp to the text as it stands.
 */
export function selectedQuoteText(
  text: string,
  selection: { start: number; end: number },
): string {
  const start = Math.max(0, Math.min(text.length, Math.min(selection.start, selection.end)));
  const end = Math.max(0, Math.min(text.length, Math.max(selection.start, selection.end)));
  return text.slice(start, end).trim();
}

/**
 * The code a selection lies wholly inside, so "Save to note" can mark the
 * excerpt as code (#312): a fenced block names its language, an indented
 * block or an inline snippet is code with no language named, matching
 * desktop. The Quote part sheet holds the raw message text, fences
 * included, and the selection offsets into it, so this is read off
 * positions, not guessed from matching lines. Null means not plainly
 * code: prose, or a selection touching a fence or the backticks around a
 * snippet, or spanning out of the code. The first and last picked lines
 * may start or end mid-line.
 */
function codeSelection(
  text: string,
  selection: { start: number; end: number },
): { language: string; indented: boolean } | null {
  let start = Math.max(0, Math.min(text.length, Math.min(selection.start, selection.end)));
  let end = Math.max(0, Math.min(text.length, Math.max(selection.start, selection.end)));
  while (start < end && /\s/.test(text[start]!)) start++;
  while (end > start && /\s/.test(text[end - 1]!)) end--;
  if (start >= end) return null;
  const ranges: { start: number; end: number; indented: boolean }[] = [];
  // Inline snippets on one prose line: a backtick run closed by a later run
  // of exactly the same length, escapes aside. The content range is what a
  // selection must lie inside, so picking the backticks stays plain.
  const scanInline = (line: string, at: number) => {
    let i = 0;
    while (i < line.length) {
      if (line[i] === "\\") { i += 2; continue; }
      if (line[i] !== "`") { i++; continue; }
      let ticks = 0;
      while (line[i + ticks] === "`") ticks++;
      let close = -1;
      for (let j = i + ticks; j < line.length;) {
        if (line[j] !== "`") { j++; continue; }
        let run = 0;
        while (line[j + run] === "`") run++;
        if (run === ticks) { close = j; break; }
        j += run;
      }
      if (close < 0) { i += ticks; continue; }
      ranges.push({ start: at + i + ticks, end: at + close, indented: false });
      i = close + ticks;
    }
  };
  let open: { marker: string; language: string; contentStart: number } | null = null;
  // An indented block, as desktop reads it: it only starts after a blank
  // line, never interrupting a paragraph, and never under a list item or
  // quote, where the indent is their content. Blank lines may sit inside.
  let indented: { start: number; end: number } | null = null;
  let afterBlank = true;
  let prevListOrQuote = false;
  const closeIndented = () => {
    if (indented) ranges.push({ ...indented, indented: true });
    indented = null;
  };
  let at = 0;
  while (at <= text.length) {
    const newline = text.indexOf("\n", at);
    const lineEnd = newline === -1 ? text.length : newline;
    const line = text.slice(at, lineEnd).replace(/\r$/, "");
    const marker = /^ {0,3}(`{3,}|~{3,})(.*)$/.exec(line);
    if (open) {
      if (marker && marker[1]![0] === open.marker[0] && marker[1]!.length >= open.marker.length && !marker[2]!.trim()) {
        if (start >= open.contentStart && end <= at) return { language: open.language, indented: false };
        open = null;
        afterBlank = false;
        prevListOrQuote = false;
      }
    } else if (marker && !(marker[1]![0] === "`" && marker[2]!.includes("`"))) {
      closeIndented();
      const word = marker[2]!.trim().split(/\s+/)[0] ?? "";
      open = {
        marker: marker[1]!,
        language: /^[\w#+.-]+$/.test(word) ? word : "",
        contentStart: newline === -1 ? text.length : newline + 1,
      };
      afterBlank = false;
      prevListOrQuote = false;
    } else if (/^(?: {4}|\t)/.test(line) && (indented || (afterBlank && !prevListOrQuote))) {
      indented ??= { start: at, end: lineEnd };
      indented.end = lineEnd;
      afterBlank = false;
    } else if (!line.trim()) {
      afterBlank = true;
    } else {
      closeIndented();
      scanInline(line, at);
      afterBlank = false;
      prevListOrQuote = /^\s{0,3}(?:>|[-*+]\s|\d+[.)]\s)/.test(line);
    }
    if (newline === -1) break;
    at = newline + 1;
  }
  closeIndented();
  // An unclosed fence runs to the end of the message.
  if (open && start >= open.contentStart) return { language: open.language, indented: false };
  const range = ranges.find((held) => start >= held.start && end <= held.end);
  return range ? { language: "", indented: range.indented } : null;
}

/** The language of the code a selection lies wholly inside, or null for prose. */
export function selectedCodeLanguage(
  text: string,
  selection: { start: number; end: number },
): string | null {
  return codeSelection(text, selection)?.language ?? null;
}

/**
 * A selection as "Save to note" writes it: the picked text, dedented when
 * it came from an indented block (the sheet holds raw text, the note holds
 * the code as it rendered), with its code language when it is plainly code.
 */
export function savedExcerptSelection(
  text: string,
  selection: { start: number; end: number },
): { text: string; codeLanguage?: string } {
  const code = codeSelection(text, selection);
  const picked = selectedQuoteText(text, selection);
  return {
    text: code?.indented
      ? picked.split("\n").map((line) => line.replace(/^(?: {4}|\t)/, "")).join("\n")
      : picked,
    ...(code ? { codeLanguage: code.language } : {}),
  };
}

/** A short stable mark for one quoted text, so parts of one message stay distinct chips. */
function quoteTextMark(text: string): string {
  let hash = 0x811c9dc5;
  for (let i = 0; i < text.length; i++) {
    hash ^= text.charCodeAt(i);
    hash = Math.imul(hash, 0x01000193);
  }
  return `${text.length}-${(hash >>> 0).toString(36)}`;
}

/** A message or a selected part of one as a chip: capped, source kept, no comment yet. Null when there is nothing to quote. */
export function makeQuoteChip(selected: string, source: QuoteSource): QuoteChip | null {
  const trimmed = selected.trim();
  if (!trimmed) return null;
  const truncated = trimmed.length > MAX_QUOTE_CHARS;
  const text = capQuoteChars(trimmed);
  return {
    id: `${source.threadId}:${source.messageId}:${quoteTextMark(text)}`,
    text,
    role: source.role,
    truncated,
    sourceThreadId: source.threadId,
    sourceSeq: source.seq,
    sourceMessageId: source.messageId,
    sourceTurnId: source.turnId,
    ...(source.projectId ? { sourceProjectId: source.projectId } : {}),
    comment: "",
  };
}

export type AddQuoteResult = "added" | "duplicate" | "full";

/**
 * Add a chip; quoting the same text from the same message again keeps the
 * held chip (and its comment), while a different part of that message is
 * its own chip. The text comparison also catches chips saved before part
 * quoting, whose ids named only the message.
 */
export function addQuoteChip(list: readonly QuoteChip[], chip: QuoteChip): { list: QuoteChip[]; result: AddQuoteResult } {
  if (list.some((held) => held.id === chip.id
    || (held.sourceThreadId === chip.sourceThreadId
      && held.sourceMessageId === chip.sourceMessageId
      && held.text === chip.text)))
    return { list: [...list], result: "duplicate" };
  if (list.length >= MAX_QUOTE_CHIPS) return { list: [...list], result: "full" };
  return { list: [...list, chip], result: "added" };
}

/** The chip's source line: whose message, whether it was cut, and whether its source is gone. */
export function quoteChipLabel(chip: QuoteChip, sourceAvailable = true): string {
  const whose = chip.role === "user" ? "Your message" : "Assistant reply";
  const parts = [whose];
  if (chip.truncated) parts.push("truncated");
  if (!sourceAvailable) parts.push("source unavailable");
  return parts.join(" · ");
}

/**
 * Whether tapping the chip can jump back to its source. A chip whose source
 * thread is gone still sends as attributed quoted text with its comment;
 * only the jump goes away. Absence from the thread list alone does not prove
 * a thread is gone: the list may not have loaded yet, and settled threads
 * page out of it (`omittedByProject` counts those per project), so both
 * unknowns keep the jump rather than stranding a live source.
 */
export function quoteChipJumpAvailable(
  chip: QuoteChip,
  known: {
    currentThreadId?: string;
    listedThreadIds: ReadonlySet<string>;
    listsReady: boolean;
    omittedByProject: Readonly<Record<string, number>>;
  },
): boolean {
  if (chip.sourceThreadId === known.currentThreadId) return true;
  if (known.listedThreadIds.has(chip.sourceThreadId)) return true;
  if (!known.listsReady) return true;
  if (chip.sourceProjectId && (known.omittedByProject[chip.sourceProjectId] ?? 0) > 0) return true;
  return false;
}

/** The chip's one-line face: the quote's first line, clipped on a grapheme boundary so an emoji at the cut stays whole. */
export function quoteChipPreview(text: string, width = 64): string {
  const line = text.split("\n").find((part) => part.trim())?.trim() ?? "";
  return clipGraphemesWithin(line, width);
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

// ---- the persisted format ----

/**
 * The on-device envelope version. A file written by a newer app is left
 * exactly as found (never misread, never overwritten), so downgrading and
 * upgrading again keeps the chips; see `parseQuoteChipsStore`.
 */
export const QUOTE_CHIPS_STORE_VERSION = 1;

/** Every draft's held chips, keyed by thread id or "new". */
export type QuoteChipDrafts = Record<string, QuoteChip[]>;

const isRecord = (value: unknown): value is Record<string, unknown> =>
  !!value && typeof value === "object" && !Array.isArray(value);
const isNonEmptyString = (value: unknown): value is string =>
  typeof value === "string" && value.length > 0;

/**
 * A stored chip, checked field by field; anything else drops the chip, never
 * the draft around it. The text is re-capped the way `makeQuoteChip` caps
 * it, so a hand-edited or half-written file cannot restore a chip that
 * misstates its quote or sends past the cap.
 */
export function readQuoteChip(value: unknown): QuoteChip | null {
  if (!isRecord(value)) return null;
  if (!isNonEmptyString(value.id) || !isNonEmptyString(value.text)) return null;
  if (value.role !== "user" && value.role !== "assistant") return null;
  if (!isNonEmptyString(value.sourceThreadId)) return null;
  if (!isNonEmptyString(value.sourceMessageId) || !isNonEmptyString(value.sourceTurnId)) return null;
  if (typeof value.sourceSeq !== "number" || !Number.isFinite(value.sourceSeq) || value.sourceSeq < 0)
    return null;
  if (value.comment !== undefined && typeof value.comment !== "string") return null;
  if (value.truncated !== undefined && typeof value.truncated !== "boolean") return null;
  if (value.sourceProjectId !== undefined && !isNonEmptyString(value.sourceProjectId)) return null;
  const text = value.text.trim();
  if (!text) return null;
  const overCap = text.length > MAX_QUOTE_CHARS;
  // A chip stored by the old cap can sit exactly at the cap ending in half
  // a character; that half cannot stand alone, so restore drops it.
  const last = text.charCodeAt(text.length - 1);
  const legacyHalf = text.length === MAX_QUOTE_CHARS && last >= 0xd800 && last <= 0xdbff;
  return {
    id: value.id,
    text: overCap ? capQuoteChars(text) : legacyHalf ? text.slice(0, -1).trimEnd() : text,
    role: value.role,
    truncated: value.truncated === true || overCap || legacyHalf,
    sourceThreadId: value.sourceThreadId,
    sourceSeq: Math.trunc(value.sourceSeq),
    sourceMessageId: value.sourceMessageId,
    sourceTurnId: value.sourceTurnId,
    ...(isNonEmptyString(value.sourceProjectId) ? { sourceProjectId: value.sourceProjectId } : {}),
    comment: typeof value.comment === "string" ? value.comment : "",
  };
}

/** Stored chips for one draft: valid ones in order, duplicates dropped, cap kept. */
export function readQuoteChips(value: unknown): QuoteChip[] {
  if (!Array.isArray(value)) return [];
  const chips: QuoteChip[] = [];
  const seen = new Set<string>();
  for (const held of value) {
    const chip = readQuoteChip(held);
    if (!chip || seen.has(chip.id)) continue;
    seen.add(chip.id);
    chips.push(chip);
    if (chips.length >= MAX_QUOTE_CHIPS) break;
  }
  return chips;
}

export type QuoteChipsStoreRead =
  | { status: "empty"; drafts: QuoteChipDrafts }
  | { status: "ok"; drafts: QuoteChipDrafts }
  | { status: "unsupported"; drafts: QuoteChipDrafts }
  | { status: "corrupt"; drafts: QuoteChipDrafts };

/**
 * The saved chips, tolerantly per chip but strictly per envelope: an
 * unreadable file, or one a newer app wrote, reports its status instead of
 * pretending to be empty, so the caller can leave the file untouched rather
 * than overwrite chips it cannot read. A chip whose source thread is gone
 * is kept whole; only its jump back goes away (`quoteChipJumpAvailable`).
 */
export function parseQuoteChipsStore(raw: string | null | undefined): QuoteChipsStoreRead {
  if (!raw) return { status: "empty", drafts: {} };
  let parsed: unknown;
  try {
    parsed = JSON.parse(raw);
  } catch {
    return { status: "corrupt", drafts: {} };
  }
  if (!isRecord(parsed) || typeof parsed.version !== "number" || !Number.isInteger(parsed.version))
    return { status: "corrupt", drafts: {} };
  if (parsed.version > QUOTE_CHIPS_STORE_VERSION) return { status: "unsupported", drafts: {} };
  if (parsed.version < 1 || !isRecord(parsed.drafts)) return { status: "corrupt", drafts: {} };
  const drafts: QuoteChipDrafts = {};
  for (const [key, value] of Object.entries(parsed.drafts)) {
    if (!key) continue;
    const chips = readQuoteChips(value);
    if (chips.length) drafts[key] = chips;
  }
  return { status: "ok", drafts };
}

export function serializeQuoteChipsStore(drafts: QuoteChipDrafts): string {
  const kept: QuoteChipDrafts = {};
  for (const [key, chips] of Object.entries(drafts))
    if (key && chips.length) kept[key] = chips.slice(0, MAX_QUOTE_CHIPS);
  return JSON.stringify({ version: QUOTE_CHIPS_STORE_VERSION, drafts: kept });
}

/**
 * Restored chips meeting chips already held this session (a quote seeded
 * into the composer before the restore landed): restored order stands, the
 * session's copy of a chip wins over the saved one (its comment is newer),
 * session-only chips follow, and the cap still holds.
 */
export function mergeRestoredQuoteChips(
  restored: readonly QuoteChip[],
  current: readonly QuoteChip[],
): QuoteChip[] {
  const merged = restored.map((chip) => current.find((held) => held.id === chip.id) ?? chip);
  for (const chip of current)
    if (!merged.some((held) => held.id === chip.id)) merged.push(chip);
  return merged.slice(0, MAX_QUOTE_CHIPS);
}

// ---- the per-draft store ----

const chipsByKey = new Map<string, QuoteChip[]>();
const noChips: QuoteChip[] = [];
const listeners = new Set<() => void>();

/**
 * How a store change reaches the device. Structural changes (add, remove,
 * take for sending, clear) write at once, so a sent or removed chip can
 * never resurrect on the next launch; comment typing may coalesce briefly
 * ("soon"), with a flush when the app backgrounds.
 */
export type QuoteChipsPersister = (drafts: QuoteChipDrafts, urgency: "now" | "soon") => void;
let persister: QuoteChipsPersister | null = null;

/** Attach (or detach, in tests) the on-device writer; `quoteChips.ts` owns the real one. */
export function setQuoteChipsPersister(next: QuoteChipsPersister | null) {
  persister = next;
}

/** A snapshot of every draft's chips, for the persister. */
export function quoteChipDrafts(): QuoteChipDrafts {
  return Object.fromEntries([...chipsByKey].map(([key, chips]) => [key, [...chips]]));
}

function publish(key: string, list: QuoteChip[], urgency: "now" | "soon" = "now") {
  if (list.length) chipsByKey.set(key, list);
  else chipsByKey.delete(key);
  for (const listener of listeners) listener();
  persister?.(quoteChipDrafts(), urgency);
}

export function subscribeQuoteChips(listener: () => void): () => void {
  listeners.add(listener);
  return () => listeners.delete(listener);
}

export function quoteChipsFor(key: string): QuoteChip[] {
  return chipsByKey.get(key) ?? noChips;
}

/**
 * Restore the saved drafts into the store. Merging (never replacing) keeps a
 * chip seeded into a composer before the restore landed, and restoring does
 * not write back: the file already says this.
 */
export function hydrateQuoteChips(drafts: QuoteChipDrafts) {
  let changed = false;
  for (const [key, restored] of Object.entries(drafts)) {
    if (!restored.length) continue;
    const merged = mergeRestoredQuoteChips(restored, quoteChipsFor(key));
    chipsByKey.set(key, merged);
    changed = true;
  }
  if (changed) for (const listener of listeners) listener();
}

/** Quote a message into a draft; the result says whether a chip landed, was already held, or the draft is full. */
export function addQuoteToDraft(key: string, chip: QuoteChip): AddQuoteResult {
  const { list, result } = addQuoteChip(quoteChipsFor(key), chip);
  if (result === "added") publish(key, list);
  return result;
}

export function setQuoteChipComment(key: string, id: string, comment: string) {
  const held = quoteChipsFor(key);
  if (!held.some((chip) => chip.id === id && chip.comment !== comment)) return;
  publish(key, held.map((chip) => (chip.id === id ? { ...chip, comment } : chip)), "soon");
}

export function removeQuoteChip(key: string, id: string) {
  const held = quoteChipsFor(key);
  if (!held.some((chip) => chip.id === id)) return;
  publish(key, held.filter((chip) => chip.id !== id));
}

/** Clear a draft's chips whole (the composer was cleared, e.g. stashed), persisted copy included. */
export function clearQuoteChips(key: string) {
  if (!chipsByKey.has(key)) return;
  publish(key, []);
}

/** Take a draft's chips for sending (or restore them after a failed send). */
export function takeQuoteChips(key: string): QuoteChip[] {
  const held = quoteChipsFor(key);
  if (held.length) publish(key, []);
  return held;
}

/**
 * The thread finished moving to another machine: its chips move to the thread
 * it continues as, merged beside any chips already held there. The cap still
 * holds, held chips first, the same cut the saved file would make on the
 * next launch. A replay finds no chips under the old id.
 */
export function carryQuoteChips(fromKey: string, toKey: string): boolean {
  if (fromKey === toKey) return false;
  const carried = quoteChipsFor(fromKey);
  if (!carried.length) return false;
  const held = quoteChipsFor(toKey);
  publish(toKey, [...held, ...carried.filter((chip) => !held.some((other) => other.id === chip.id))].slice(0, MAX_QUOTE_CHIPS));
  publish(fromKey, []);
  return true;
}

export function restoreQuoteChips(key: string, chips: readonly QuoteChip[]) {
  if (!chips.length) return;
  const held = quoteChipsFor(key);
  publish(key, [...chips.filter((chip) => !held.some((other) => other.id === chip.id)), ...held].slice(0, MAX_QUOTE_CHIPS));
}
