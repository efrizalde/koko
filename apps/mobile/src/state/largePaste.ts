// Very large pastes in the mobile composer (#41): a paste at or above the
// desktop threshold folds out of the draft into a chip instead of landing
// inline, so a long log stays editable around and never slows the text
// field down. Conversion is never silent: the composer shows a notice
// naming the size, with an inline undo that puts the text back where it
// was pasted. On send a folded paste goes out as pasted text content (a
// text part at the place it was pasted), not as a plain file attachment,
// so the receiving side folds the wall the same way it folds any long
// user message. The paste's own text is never scanned for composer
// tokens: a log mentioning `@file1` or `/skill` stays literal.
//
// This module is kept free of native imports so its rules are testable
// in Node, like the attachment upload queue's model.
import { clipGraphemesWithin } from "../../../../packages/koko-client/src/text.ts";
import type { ContentPart } from "./protocol";

/** Pastes at or above this many UTF-8 bytes fold, matching the desktop. */
export const LARGE_PASTE_BYTES = 4 * 1024;

/** One folded paste held by the draft, anchored where it was pasted. */
export interface FoldedPaste {
  id: string;
  /** `pasted-text.txt`, `pasted-text-2.txt`, …: the chip's name. */
  name: string;
  text: string;
  /** UTF-8 byte count, for the notice and the chip. */
  bytes: number;
  lines: number;
  /** Offset in the current draft where the paste was taken out. */
  at: number;
}

const encoder = new TextEncoder();

/**
 * Text seeded into the composer from outside it (a shared prompt link, a
 * file quote) folds at the same threshold as a paste, so a large seed
 * lands as the same chip instead of a wall of inline text. Null under
 * the threshold, so small seeds land inline exactly as before.
 */
export function foldableSeed(
  seed: string,
): { text: string; bytes: number; lines: number } | null {
  if (seed.length * 4 < LARGE_PASTE_BYTES) return null;
  const bytes = encoder.encode(seed).length;
  if (bytes < LARGE_PASTE_BYTES) return null;
  return { text: seed, bytes, lines: seed.split("\n").length };
}

/**
 * The one contiguous edit between two drafts: what was removed from
 * `previous` at `start`, and what replaced it in `next`. A paste, a
 * deletion, and ordinary typing all read as this single range, which is
 * how the composer tells a paste from typing without a paste event.
 */
export function editRange(
  previous: string,
  next: string,
): { start: number; removedEnd: number; insertedEnd: number } {
  let start = 0;
  const max = Math.min(previous.length, next.length);
  while (start < max && previous[start] === next[start]) start++;
  let tail = 0;
  while (
    tail < max - start &&
    previous[previous.length - 1 - tail] === next[next.length - 1 - tail]
  )
    tail++;
  return {
    start,
    removedEnd: previous.length - tail,
    insertedEnd: next.length - tail,
  };
}

/**
 * A paste that should fold: the draft with the paste taken back out, and
 * the paste itself. Null for small pastes, typing, and deletions, so
 * they stay inline exactly as before. A replacement paste counts the new
 * text only; the text it replaced is already gone from the draft.
 */
export function scanLargePaste(
  previous: string,
  next: string,
): { draft: string; at: number; text: string; bytes: number; lines: number } | null {
  const { start, insertedEnd } = editRange(previous, next);
  // Each UTF-16 code unit encodes to at most 4 UTF-8 bytes, so short
  // inserts can never reach the threshold and skip the encode.
  if ((insertedEnd - start) * 4 < LARGE_PASTE_BYTES) return null;
  const text = next.slice(start, insertedEnd);
  const bytes = encoder.encode(text).length;
  if (bytes < LARGE_PASTE_BYTES) return null;
  return {
    draft: next.slice(0, start) + next.slice(insertedEnd),
    at: start,
    text,
    bytes,
    lines: text.split("\n").length,
  };
}

/**
 * Keep folded pastes anchored while the draft is edited around them: an
 * edit before a paste shifts it by the edit's size change, an edit after
 * it leaves it, and an edit that replaces the text a paste sits in
 * collapses the paste to the start of that replacement. The paste text
 * itself is never touched, so no edit can lose or duplicate it.
 */
export function adjustFoldedPastes(
  pastes: readonly FoldedPaste[],
  previous: string,
  next: string,
): FoldedPaste[] {
  if (!pastes.length || previous === next) return [...pastes];
  const { start, removedEnd, insertedEnd } = editRange(previous, next);
  const delta = insertedEnd - start - (removedEnd - start);
  return pastes.map((paste) => {
    if (paste.at <= start) return paste;
    if (paste.at >= removedEnd) return { ...paste, at: paste.at + delta };
    return { ...paste, at: start };
  });
}

/** The draft with a folded paste put back inline at its anchor (clamped). */
export function withPasteInline(
  draft: string,
  paste: FoldedPaste,
): { text: string; caret: number } {
  const at = Math.min(Math.max(paste.at, 0), draft.length);
  return {
    text: draft.slice(0, at) + paste.text + draft.slice(at),
    caret: at + paste.text.length,
  };
}

/** `pasted-text.txt`, then `pasted-text-2.txt`…: a name nothing in the draft already uses. */
export function pastedTextName(existing: Iterable<string>): string {
  const taken = new Set([...existing].map((name) => name.toLowerCase()));
  if (!taken.has("pasted-text.txt")) return "pasted-text.txt";
  for (let n = 2; ; n++) {
    const name = `pasted-text-${n}.txt`;
    if (!taken.has(name)) return name;
  }
}

/** The notice's preview: the first lines, each clipped, so a log reads as itself. */
export function pastePreview(text: string, lines = 2, width = 72): string {
  return text
    .split("\n")
    .slice(0, lines)
    .map((line) => clipGraphemesWithin(line, width))
    .join(" ⏎ ");
}

// A folded paste rides through the structured-text builder as a sentinel
// at its anchor, then expands back into a text part. Building the draft
// around sentinels keeps boundary whitespace and token placement exactly
// as a plain send, while the paste's own text is never token-scanned.
// The sentinel carries the paste's id, so typed text cannot collide
// with it in practice; the private-use brackets keep it out of prose.
const sentinel = (paste: FoldedPaste) => `\uE000pasted-text:${paste.id}\uE001`;

/** The draft with each folded paste's sentinel at its anchor, in draft order. */
export function draftWithPasteSentinels(
  draft: string,
  pastes: readonly FoldedPaste[],
): string {
  if (!pastes.length) return draft;
  const ordered = [...pastes].sort((a, b) => a.at - b.at);
  let out = "";
  let cursor = 0;
  for (const paste of ordered) {
    const at = Math.min(Math.max(paste.at, cursor), draft.length);
    out += draft.slice(cursor, at) + sentinel(paste);
    cursor = at;
  }
  return out + draft.slice(cursor);
}

/**
 * Expand sentinels in built parts back into pasted text: each folded
 * paste becomes its own text part where it was pasted, adjacent text
 * merges, and every other part passes through untouched. A sentinel the
 * builder trimmed away (it cannot: sentinels are not whitespace) or a
 * paste missing from `pastes` leaves the parts as built.
 */
export function expandFoldedPastes(
  parts: readonly ContentPart[],
  pastes: readonly FoldedPaste[],
): ContentPart[] {
  if (!pastes.length) return [...parts];
  const bySentinel = new Map(pastes.map((paste) => [sentinel(paste), paste]));
  const out: ContentPart[] = [];
  // A paste part is sealed: prose after it starts a new part instead of
  // merging into the pasted text.
  let sealed = false;
  const pushText = (text: string) => {
    if (!text) return;
    const previous = out[out.length - 1];
    if (!sealed && previous?.type === "text")
      out[out.length - 1] = { type: "text", text: previous.text + text };
    else out.push({ type: "text", text });
    sealed = false;
  };
  for (const part of parts) {
    if (part.type !== "text") {
      out.push(part);
      continue;
    }
    let rest = part.text;
    for (;;) {
      let found: { index: number; mark: string; paste: FoldedPaste } | null = null;
      for (const [mark, paste] of bySentinel) {
        const index = rest.indexOf(mark);
        if (index >= 0 && (!found || index < found.index))
          found = { index, mark, paste };
      }
      if (!found) break;
      pushText(rest.slice(0, found.index));
      // The paste is its own part, never merged into the prose around
      // it, so the receiving side sees pasted text content as such.
      out.push({ type: "text", text: found.paste.text });
      sealed = true;
      rest = rest.slice(found.index + found.mark.length);
    }
    pushText(rest);
  }
  return out;
}
