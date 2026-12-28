// The mobile prompt stash (#40): drafts set aside on purpose from the
// composer menu, with their attachments, mention chips and folded large
// pastes (#41), to restore later
// from any composer on this phone. Pure, so the rules are testable; the
// document-file side lives in `promptStash.ts`. Bounded at a hundred entries
// and never silently pruned: a full stash refuses the next draft until the
// person restores or deletes one, matching the desktop stash. An entry
// remembers the machine its attachments were uploaded to, so a restore
// elsewhere transfers them there instead of sending another machine's
// uploads (`Composer.tsx`, `machineRequests.ts`).
import { clipGraphemesWithin } from "../../../../packages/koko-client/src/text.ts";
import { isAttachmentLabel, type DraftAttachment } from "./attachmentMentions.ts";
import type { FoldedPaste } from "./largePaste.ts";
import { quoteChipPreview, readQuoteChips, type QuoteChip } from "./quoteChipsModel.ts";
import type { ContentPart } from "./protocol";

/** Who a stashed draft's attachments belong to: a thread's machine, an explicit machine, or the computer the phone was at. */
export interface StashOwner {
  threadId?: string;
  machineId?: string;
}

export interface PromptStashEntry {
  id: string;
  /** When it was stashed (ISO), for the list. */
  at: string;
  text: string;
  /** Draft attachments with their `@image1` labels, in draft order. */
  attachments: DraftAttachment[];
  /** Inline mention chips the text's tokens stand for. */
  selectedParts: ContentPart[];
  /**
   * Very large pastes folded out of the draft (#41), anchored in `text`.
   * Absent on entries stashed before folded pastes rode the stash.
   */
  foldedPastes?: FoldedPaste[];
  /**
   * Citation chips held above the composer, comments included, in draft
   * order. Absent on entries stashed before chips rode the stash; stashing
   * clears them from the draft (and its persisted copy) like the rest.
   */
  quoteChips?: QuoteChip[];
  owner: StashOwner;
  /** The machine its attachments were uploaded to, when it could be named. */
  machineId?: string;
  /** The thread the draft was written in, when there was one. */
  threadId?: string;
}

export const PROMPT_STASH_LIMIT = 100;

/** Newest first, for the list. */
export function stashNewestFirst(entries: readonly PromptStashEntry[]): PromptStashEntry[] {
  return [...entries].reverse();
}

/** Add one entry, or refuse when full: nothing is dropped to make room. */
export function addStashEntry(
  entries: readonly PromptStashEntry[],
  entry: PromptStashEntry,
): PromptStashEntry[] | null {
  if (entries.length >= PROMPT_STASH_LIMIT) return null;
  if (entries.some((held) => held.id === entry.id)) return [...entries];
  return [...entries, entry];
}

export function removeStashEntry(
  entries: readonly PromptStashEntry[],
  id: string,
): PromptStashEntry[] {
  return entries.filter((entry) => entry.id !== id);
}

/**
 * Put a discarded entry back where it sat, for the Undo toast: exact prior
 * place, not the top of the list. Null when the stash filled meanwhile, so
 * nothing is dropped to make room; an id already held stays as it is.
 */
export function restoreStashEntry(
  entries: readonly PromptStashEntry[],
  entry: PromptStashEntry,
  index: number,
): PromptStashEntry[] | null {
  if (entries.some((held) => held.id === entry.id)) return [...entries];
  if (entries.length >= PROMPT_STASH_LIMIT) return null;
  const at = Math.min(Math.max(index, 0), entries.length);
  return [...entries.slice(0, at), entry, ...entries.slice(at)];
}

/** One line for the stash list: the prompt's first words, or what it carries. */
export function stashPreview(entry: PromptStashEntry): string {
  const text = entry.text.replace(/\s+/g, " ").trim();
  if (text) return clipGraphemesWithin(text, 80);
  const names = [
    ...entry.attachments.flatMap((held) =>
      held.part.type === "attachment" ? [held.part.name] : [],
    ),
    ...(entry.foldedPastes ?? []).map((paste) => paste.name),
  ];
  if (names.length) return names.join(", ");
  const chip = entry.quoteChips?.[0];
  return chip ? quoteChipPreview(chip.text, 80) : "Empty prompt";
}

/**
 * What restoring an entry's attachments takes on the current machine:
 * verify them where they are when the machine matches (or either side could
 * not be named, where the existence check still catches an upload that is
 * not there), and transfer the bytes when the machines are known to differ,
 * so one machine's uploads are never sent to another.
 */
export function stashAttachmentAction(
  entryMachineId: string | undefined,
  currentMachineId: string | undefined,
): "verify" | "transfer" {
  return entryMachineId && currentMachineId && entryMachineId !== currentMachineId
    ? "transfer"
    : "verify";
}

const isRecord = (value: unknown): value is Record<string, unknown> =>
  !!value && typeof value === "object" && !Array.isArray(value);
const isString = (value: unknown): value is string => typeof value === "string";
const isNonEmptyString = (value: unknown): value is string =>
  typeof value === "string" && value.length > 0;
const isFiniteNumber = (value: unknown): value is number =>
  typeof value === "number" && Number.isFinite(value);
const optionalString = (value: unknown): boolean =>
  value === undefined || value === null || isString(value);

/** A stored content part, checked field by field; anything else drops its entry. */
function readPart(value: unknown): ContentPart | null {
  if (!isRecord(value) || !isString(value.type)) return null;
  switch (value.type) {
    case "text":
      return isString(value.text) ? (value as ContentPart) : null;
    case "attachment":
      return isNonEmptyString(value.asset_id) &&
        isString(value.name) &&
        isString(value.media_type) &&
        isFiniteNumber(value.size)
        ? (value as ContentPart)
        : null;
    case "image":
    case "audio":
      return isString(value.media_type) && isString(value.data)
        ? (value as ContentPart)
        : null;
    case "media":
      return isRecord(value.media) &&
        isNonEmptyString(value.media.hash) &&
        isString(value.media.mime) &&
        isFiniteNumber(value.media.size)
        ? (value as ContentPart)
        : null;
    case "file_mention":
      return isNonEmptyString(value.path) ? (value as ContentPart) : null;
    case "skill":
    case "mention":
      return isString(value.name) && isNonEmptyString(value.path) && optionalString(value.display_name)
        ? (value as ContentPart)
        : null;
    case "thread_reference":
      return isNonEmptyString(value.thread_id) &&
        isString(value.title) &&
        optionalString(value.project_id) &&
        optionalString(value.agent) &&
        optionalString(value.folder)
        ? (value as ContentPart)
        : null;
    case "pull_request_reference":
      return isString(value.owner) &&
        isString(value.repo) &&
        isFiniteNumber(value.number) &&
        isString(value.url) &&
        isString(value.title) &&
        optionalString(value.project_id) &&
        optionalString(value.repo_path)
        ? (value as ContentPart)
        : null;
    default:
      // Parts Koko adds itself (system rows, forwarded messages, delegated
      // results) are never part of a draft a person stashed.
      return null;
  }
}

function readAttachment(value: unknown): DraftAttachment | null {
  if (!isRecord(value)) return null;
  const part = readPart(value.part);
  if (!part) return null;
  if (value.label !== undefined && !isAttachmentLabel(value.label)) return null;
  if (value.borrowed !== undefined && typeof value.borrowed !== "boolean") return null;
  return {
    part,
    ...(value.label ? { label: value.label } : {}),
    ...(value.borrowed ? { borrowed: true } : {}),
  };
}

const encoder = new TextEncoder();

/**
 * A stored folded paste, checked field by field; anything else drops its
 * entry. Size and line count are derived from the text itself, and the
 * anchor is clamped into the draft it was folded out of, so a hand-edited
 * or half-written entry cannot restore a chip that misstates its paste or
 * points past the end of the prompt.
 */
function readFoldedPaste(value: unknown, draftLength: number): FoldedPaste | null {
  if (!isRecord(value)) return null;
  if (!isNonEmptyString(value.id) || !isNonEmptyString(value.name)) return null;
  if (!isNonEmptyString(value.text) || !isFiniteNumber(value.at)) return null;
  return {
    id: value.id,
    name: value.name,
    text: value.text,
    bytes: encoder.encode(value.text).length,
    lines: value.text.split("\n").length,
    at: Math.min(Math.max(Math.trunc(value.at), 0), draftLength),
  };
}

function readOwner(value: unknown): StashOwner | null {
  if (value === undefined) return {};
  if (!isRecord(value)) return null;
  if (value.threadId !== undefined && !isNonEmptyString(value.threadId)) return null;
  if (value.machineId !== undefined && !isNonEmptyString(value.machineId)) return null;
  return {
    ...(isNonEmptyString(value.threadId) ? { threadId: value.threadId } : {}),
    ...(isNonEmptyString(value.machineId) ? { machineId: value.machineId } : {}),
  };
}

function readEntry(value: unknown): PromptStashEntry | null {
  if (!isRecord(value)) return null;
  if (!isNonEmptyString(value.id) || !isString(value.at) || !isString(value.text)) return null;
  if (!Array.isArray(value.attachments) || !Array.isArray(value.selectedParts)) return null;
  const attachments: DraftAttachment[] = [];
  for (const held of value.attachments) {
    const attachment = readAttachment(held);
    if (!attachment) return null;
    attachments.push(attachment);
  }
  const selectedParts: ContentPart[] = [];
  for (const held of value.selectedParts) {
    const part = readPart(held);
    if (!part) return null;
    selectedParts.push(part);
  }
  const foldedPastes: FoldedPaste[] = [];
  if (value.foldedPastes !== undefined) {
    if (!Array.isArray(value.foldedPastes)) return null;
    const seen = new Set<string>();
    for (const held of value.foldedPastes) {
      const paste = readFoldedPaste(held, value.text.length);
      // Two chips sharing an id would expand as one on send, so the entry
      // is broken rather than restored short a paste.
      if (!paste || seen.has(paste.id)) return null;
      seen.add(paste.id);
      foldedPastes.push(paste);
    }
  }
  // Chips are checked like the persisted draft chips; a broken one drops
  // alone, and an entry holding only chips is still a stashed prompt.
  const quoteChips = value.quoteChips === undefined ? [] : readQuoteChips(value.quoteChips);
  if (value.quoteChips !== undefined && !Array.isArray(value.quoteChips)) return null;
  const owner = readOwner(value.owner);
  if (!owner) return null;
  if (value.machineId !== undefined && !isNonEmptyString(value.machineId)) return null;
  if (value.threadId !== undefined && !isNonEmptyString(value.threadId)) return null;
  // An entry with nothing in it is not a stashed prompt.
  if (
    !value.text.trim() &&
    !attachments.length &&
    !selectedParts.length &&
    !foldedPastes.length &&
    !quoteChips.length
  )
    return null;
  return {
    id: value.id,
    at: value.at,
    text: value.text,
    attachments,
    selectedParts,
    ...(foldedPastes.length ? { foldedPastes } : {}),
    ...(quoteChips.length ? { quoteChips } : {}),
    owner,
    ...(isNonEmptyString(value.machineId) ? { machineId: value.machineId } : {}),
    ...(isNonEmptyString(value.threadId) ? { threadId: value.threadId } : {}),
  };
}

/**
 * The saved stash, tolerantly: unreadable text, an unknown shape or a broken
 * entry drops only itself, never the whole list. Accepts the versioned
 * envelope and a bare array. A list longer than the bound keeps its newest
 * entries, the ones a person stashed last.
 */
export function parsePromptStash(raw: string | null | undefined): PromptStashEntry[] {
  if (!raw) return [];
  let parsed: unknown;
  try {
    parsed = JSON.parse(raw);
  } catch {
    return [];
  }
  const list = Array.isArray(parsed)
    ? parsed
    : isRecord(parsed) && Array.isArray(parsed.entries)
      ? parsed.entries
      : [];
  const entries: PromptStashEntry[] = [];
  const seen = new Set<string>();
  for (const held of list) {
    const entry = readEntry(held);
    if (!entry || seen.has(entry.id)) continue;
    seen.add(entry.id);
    entries.push(entry);
  }
  return entries.slice(-PROMPT_STASH_LIMIT);
}

export function serializePromptStash(entries: readonly PromptStashEntry[]): string {
  return JSON.stringify({ version: 1, entries: entries.slice(-PROMPT_STASH_LIMIT) });
}
