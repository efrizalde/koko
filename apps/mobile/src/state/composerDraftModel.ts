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

import {
  extractPalMentions,
  fencedCodeRanges,
  type ComposerMentionReference,
} from "../../../../packages/koko-client/src/composerTokens.ts";
import { supportsThreadPalMentions } from "../../../../packages/koko-client/src/pals.ts";
import { parseKokoMention } from "../../../../packages/koko-client/src/userInput.ts";
import type { ContentPart } from "../../../../packages/koko-client/src/types.ts";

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

// ---- Pal mentions in regular threads ----

export type MentionKindPrefix =
  | "pal"
  | "thread"
  | "note"
  | "task"
  | "file"
  | "project"
  | "model"
  | "plugin";

const MENTION_PREFIXES: Record<string, MentionKindPrefix> = {
  pal: "pal",
  pals: "pal",
  thread: "thread",
  threads: "thread",
  note: "note",
  notes: "note",
  task: "task",
  tasks: "task",
  file: "file",
  files: "file",
  project: "project",
  projects: "project",
  model: "model",
  models: "model",
  plugin: "plugin",
  plugins: "plugin",
};

/** `note:login` selects notes matching "login"; `pal:` selects Pals only when supported. */
export function parseMentionQuery(
  query: string,
  palMentionsSupported = false,
): { kind: MentionKindPrefix | null; term: string } {
  const match = /^([a-z]+):/i.exec(query);
  const raw = match ? MENTION_PREFIXES[match[1]!.toLowerCase()] : undefined;
  const kind = raw === "pal" && !palMentionsSupported ? undefined : raw;
  return kind
    ? { kind, term: query.slice(match![0].length).trim() }
    : { kind: null, term: query.trim() };
}

/** Tagging Pals is offered only in regular threads on daemons advertising `threads.pal_mentions.v1`. */
export function canUsePalMentions(input: {
  features?: readonly string[] | null;
  isPalThread: boolean;
  chatOnly?: boolean;
}): boolean {
  return !input.isPalThread && !input.chatOnly && supportsThreadPalMentions(input.features);
}

/** Move newly tagged Pal IDs to the front, deduplicated and capped. */
export function recordRecentPalIds(
  current: readonly string[],
  added: readonly string[],
  limit = 20,
): string[] {
  const next: string[] = [];
  const seen = new Set<string>();
  for (const id of [...added, ...current]) {
    const trimmed = id.trim();
    if (!trimmed || seen.has(trimmed)) continue;
    seen.add(trimmed);
    next.push(trimmed);
    if (next.length >= limit) break;
  }
  return next;
}

export interface DraftPalChip {
  palId: string;
  displayName: string;
  token: string;
  part: Extract<ContentPart, { type: "mention" }>;
}

function tokenOutsideFences(text: string, token: string): boolean {
  if (!token || !text.includes(token)) return false;
  const fences = fencedCodeRanges(text);
  let from = 0;
  while (from <= text.length - token.length) {
    const idx = text.indexOf(token, from);
    if (idx === -1) return false;
    const end = idx + token.length;
    if (!fences.some((range) => idx < range.end && end > range.start)) return true;
    from = end;
  }
  return false;
}

/** Live removable Pal chips whose tokens are still present in `text` outside fenced code blocks. */
export function activePalMentionChips(
  text: string,
  mentionRefs: readonly ComposerMentionReference[],
): DraftPalChip[] {
  const seen = new Set<string>();
  const chips: DraftPalChip[] = [];
  for (const ref of mentionRefs) {
    const parsed = parseKokoMention(ref.part.path);
    if (parsed?.kind !== "pal" || seen.has(parsed.id)) continue;
    if (!tokenOutsideFences(text, ref.token)) continue;
    seen.add(parsed.id);
    chips.push({
      palId: parsed.id,
      displayName: (ref.part.display_name ?? ref.part.name).trim() || "Pal",
      token: ref.token,
      part: ref.part,
    });
  }
  return chips;
}

/** Remove all occurrences of a Pal chip token from draft text, collapsing the single gap it leaves. */
export function stripMentionToken(text: string, token: string): string {
  if (!token) return text;
  const escaped = token.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
  return text
    .replace(new RegExp(` ?${escaped} ?`, "g"), (match) =>
      match.startsWith(" ") && match.endsWith(" ") ? " " : "",
    )
    .replace(/ {2,}/g, " ")
    .trimStart();
}

/** Whether sending a message with Pal mentions should bypass the primary agent queue. */
export function shouldDirectSendWithPals(input: {
  chatOnly: boolean;
  supported: boolean;
  parts: readonly ContentPart[];
}): boolean {
  if (input.chatOnly || !input.supported) return false;
  return extractPalMentions(input.parts).length > 0;
}

/** When the primary agent is idle, Stop cancels any active Pal consultations. */
export function shouldStopConsultationsWhenIdle(input: {
  running: boolean;
  activeConsultationCount: number;
}): boolean {
  return !input.running && input.activeConsultationCount > 0;
}

export interface SerializedPalDraft {
  text: string;
  parts: Extract<ContentPart, { type: "mention" }>[];
}

export type SerializedPalDraftStore = Record<string, SerializedPalDraft>;

/** Keep only Pal mention parts whose tokens still exist in `text` outside fenced code blocks. */
export function serializePalMentionDraft(
  text: string,
  mentionRefs: readonly ComposerMentionReference[],
): SerializedPalDraft | null {
  const chips = activePalMentionChips(text, mentionRefs);
  if (!chips.length) return null;
  return { text, parts: chips.map((chip) => chip.part) };
}

/** Validate and restore a persisted Pal mention draft map. */
export function parsePalDraftStore(raw: string): SerializedPalDraftStore {
  if (!raw.trim()) return {};
  try {
    const parsed = JSON.parse(raw) as unknown;
    if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) return {};
    const out: SerializedPalDraftStore = {};
    for (const [threadId, entry] of Object.entries(parsed as Record<string, unknown>)) {
      if (!entry || typeof entry !== "object") continue;
      const record = entry as { text?: unknown; parts?: unknown };
      if (typeof record.text !== "string" || !Array.isArray(record.parts)) continue;
      const parts = record.parts.filter(
        (part): part is Extract<ContentPart, { type: "mention" }> => {
          if (!part || typeof part !== "object") return false;
          const candidate = part as { type?: unknown; path?: unknown; name?: unknown };
          return (
            candidate.type === "mention" &&
            typeof candidate.path === "string" &&
            typeof candidate.name === "string" &&
            parseKokoMention(candidate.path)?.kind === "pal"
          );
        },
      );
      if (parts.length) out[threadId] = { text: record.text, parts };
    }
    return out;
  } catch {
    return {};
  }
}

export function serializePalDraftStore(store: SerializedPalDraftStore): string {
  return JSON.stringify(store);
}
