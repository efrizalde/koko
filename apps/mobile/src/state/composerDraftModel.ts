// A send that waits (on an attachment upload, a skill list, or the send
// itself) must not clear a draft that changed while it waited. The composer
// snapshots exactly what was sent; when the send completes, only that exact
// snapshot leaves the draft. Text typed in the meantime, attachments added
// in the meantime (including an attachment-only draft with empty text), and
// chips seeded in the meantime are a newer draft and stay untouched.
//
// Item identity is by reference unless a key is given: a newer attachment
// that happens to carry the same asset as a sent one is still a different
// draft entry and survives. Folded pastes pass their id, since editing the
// text re-anchors a paste into a fresh object with the same id.

export interface DraftSnapshot<Attachment, Paste, Part> {
  text: string;
  attachments: readonly Attachment[];
  foldedPastes: readonly Paste[];
  selectedParts: readonly Part[];
}

/** Clear the text only when it is still exactly the text that was sent. */
export function clearSentText(current: string, sent: string): string {
  return current === sent ? "" : current;
}

/** Drop exactly the sent items; anything added while sending stays. */
export function withoutSentItems<T>(
  current: readonly T[],
  sent: readonly T[],
  key: (item: T) => unknown = (item) => item,
): T[] {
  if (!sent.length) return [...current];
  const sentKeys = new Set(sent.map(key));
  const kept = current.filter((item) => !sentKeys.has(key(item)));
  return kept.length === current.length ? [...current] : kept;
}

/** Whether the draft now holds anything beyond the sent snapshot. */
export function hasNewerDraft<Attachment, Paste, Part>(
  current: DraftSnapshot<Attachment, Paste, Part>,
  sent: DraftSnapshot<Attachment, Paste, Part>,
  pasteKey: (paste: Paste) => unknown = (paste) => paste,
): boolean {
  if (current.text !== sent.text) return true;
  const sentAttachments = new Set<unknown>(sent.attachments);
  if (current.attachments.some((entry) => !sentAttachments.has(entry))) return true;
  const sentPastes = new Set(sent.foldedPastes.map(pasteKey));
  if (current.foldedPastes.some((paste) => !sentPastes.has(pasteKey(paste)))) return true;
  const sentParts = new Set<unknown>(sent.selectedParts);
  return current.selectedParts.some((part) => !sentParts.has(part));
}

const WORD = /[\p{L}\p{N}_]/u;

/**
 * Whether the draft already holds the sent text as its own words. A plain
 * substring inside a longer word ("yes" in a newer "yesterday plan") is a
 * different draft, and treating it as held would drop the failed text.
 */
function holdsSentText(current: string, sent: string): boolean {
  for (let at = current.indexOf(sent); at >= 0; at = current.indexOf(sent, at + 1)) {
    const before = current[at - 1];
    const after = current[at + sent.length];
    if ((before === undefined || !WORD.test(before)) && (after === undefined || !WORD.test(after)))
      return true;
  }
  return false;
}

/**
 * A failed send gives its text back without overwriting a newer draft: the
 * sent text appends after whatever is drafted now (the way an edited failed
 * message returns), unless the draft already holds it. `sentPasteShift` is
 * where the sent folded pastes re-anchor in the merged text.
 */
export function failedSendTextRestore(
  current: string,
  sent: string,
): { text: string; sentPasteShift: number } {
  if (!sent || holdsSentText(current, sent))
    return { text: current || sent, sentPasteShift: 0 };
  if (!current.trim()) return { text: sent, sentPasteShift: 0 };
  return { text: `${current}\n\n${sent}`, sentPasteShift: current.length + 2 };
}

/** Merge sent items back beside newer ones, sent duplicates dropped. */
export function mergedAfterFailedSend<T>(
  current: readonly T[],
  sent: readonly T[],
  key: (item: T) => unknown = (item) => item,
): T[] {
  const held = new Set(current.map(key));
  return [...current, ...sent.filter((item) => !held.has(key(item)))];
}
