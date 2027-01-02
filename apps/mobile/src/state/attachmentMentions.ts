// `@image1` mentions for the mobile composer's draft attachments (#244),
// mirroring the desktop: every attachment carries a stable inline label for
// as long as it stays in the draft, the `@` menu lists those labels first,
// the token highlights like any other, and on send a mentioned attachment
// rides directly after its first mention while unmentioned ones keep their
// place at the head of the message. The shared token builder already places
// mentioned attachments; this module owns the labels and the head order.
import {
  COMPOSER_TRIGGER_AFTER,
  COMPOSER_TRIGGER_BEFORE,
  fencedCodeRanges,
  nextAttachmentLabel,
  structuredTokens,
  type AttachmentReference,
} from "../../../../packages/koko-client/src/composerTokens.ts";
import { fileExtension, isGenericMediaType, uploadMediaType } from "../../../../packages/koko-client/src/mediaTypes.ts";
import type { ContentPart } from "./protocol";

export type AttachmentPart = Extract<ContentPart, { type: "attachment" }>;

/** One attachment held by the draft, with the label its `@token` uses. */
export interface DraftAttachment {
  part: ContentPart;
  /** `image1`, `file1`, … for attachment parts; absent for other context parts. */
  label?: string;
  /**
   * Restored from a sent message: the upload belongs to the original
   * thread, so removing it or clearing the draft drops only the draft
   * reference and never deletes the file. Absent on a fresh attachment.
   */
  borrowed?: boolean;
}

/** What the `@` menu needs to list one draft attachment. */
export interface AttachmentMention {
  label: string;
  name: string;
  mediaType: string;
}

const LABEL = /^(?:image|audio|file|pasted)[1-9]\d*$/;

/** Whether `value` is a label this module could have handed out. */
export function isAttachmentLabel(value: unknown): value is string {
  return typeof value === "string" && LABEL.test(value);
}

const IMAGE_MEDIA_TYPES: Record<string, string> = {
  png: "image/png",
  jpg: "image/jpeg",
  jpeg: "image/jpeg",
  jfif: "image/jpeg",
  gif: "image/gif",
  webp: "image/webp",
  heic: "image/heic",
  heif: "image/heif",
  bmp: "image/bmp",
  tif: "image/tiff",
  tiff: "image/tiff",
  avif: "image/avif",
  svg: "image/svg+xml",
};

/**
 * The media type a label is derived from. A picker may report nothing, or a
 * generic binary type for an image, so an unambiguous image name decides
 * then, as it does for the upload itself. A specific reported type wins.
 */
export function attachmentMediaType(name: string, mediaType?: string | null): string {
  if (isGenericMediaType(mediaType)) {
    const image = IMAGE_MEDIA_TYPES[fileExtension(name)];
    if (image) return image;
  }
  return uploadMediaType(name, mediaType);
}

/** The next free label for a new draft attachment, avoiding every label in `taken`. */
export function nextDraftAttachmentLabel(
  name: string,
  mediaType: string | null | undefined,
  taken: Iterable<string>,
): string {
  return nextAttachmentLabel(attachmentMediaType(name, mediaType), taken);
}

function labelFor(part: ContentPart, taken: Set<string>): string | undefined {
  if (part.type !== "attachment") return undefined;
  const label = nextDraftAttachmentLabel(part.name, part.media_type, taken);
  taken.add(label);
  return label;
}

/**
 * Label attachments joining a draft, avoiding the labels already held
 * (`taken` carries the pre-upload queue's labels, which live outside the
 * composer's own state). Existing entries keep their labels untouched, so
 * removing one attachment never renumbers the rest.
 */
export function appendDraftAttachments(
  existing: readonly DraftAttachment[],
  parts: readonly ContentPart[],
  taken: Iterable<string> = [],
): DraftAttachment[] {
  const used = new Set(taken);
  for (const entry of existing) if (entry.label) used.add(entry.label);
  return [
    ...existing,
    ...parts.map((part) => {
      const label = labelFor(part, used);
      return label ? { part, label } : { part };
    }),
  ];
}

/** Distinct `@image1` / `@audio1` / `@file1` labels in `text` outside fenced code, first-appearance order. */
export function attachmentLabelsInText(text: string): string[] {
  const labels: string[] = [];
  const fences = fencedCodeRanges(text);
  // The same boundaries the shared token builder sends with, fullwidth
  // punctuation and brackets included, so a mention it placed is a
  // mention this restore can see.
  const pattern = new RegExp(
    `(^|[\\s${COMPOSER_TRIGGER_BEFORE}"'“‘])@((?:image|audio|file|pasted)[1-9]\\d*)(?=[\\s,.;:!?${COMPOSER_TRIGGER_AFTER}"'”’]|$)`,
    "g",
  );
  let match: RegExpExecArray | null;
  while ((match = pattern.exec(text))) {
    const start = match.index + match[1]!.length;
    const end = start + match[2]!.length + 1;
    if (fences.some((range) => start < range.end && end > range.start)) continue;
    if (!labels.includes(match[2]!)) labels.push(match[2]!);
  }
  return labels;
}

/**
 * Attachments coming back with an edited message: the labels their tokens in
 * `text` name are theirs again. A sent message carries unmentioned
 * attachments at its head and each mentioned one after its token, so the
 * mentioned attachments are the trailing ones, in token order; the rest get
 * the next free label, never one the text already names. A token whose
 * prefix does not match the trailing attachment stays plain text.
 */
export function restoreDraftAttachments(
  parts: readonly ContentPart[],
  text: string,
  taken: Iterable<string> = [],
): DraftAttachment[] {
  const used = new Set(taken);
  const tokens = attachmentLabelsInText(text).filter((label) => !used.has(label));
  const attachmentIndexes = parts.flatMap((part, index) => (part.type === "attachment" ? [index] : []));
  const mentioned = new Map<number, string>();
  const count = Math.min(tokens.length, attachmentIndexes.length);
  for (let index = 0; index < count; index++) {
    const partIndex = attachmentIndexes[attachmentIndexes.length - count + index]!;
    const part = parts[partIndex]!;
    const token = tokens[index]!;
    if (part.type !== "attachment") continue;
    const prefix = nextDraftAttachmentLabel(part.name, part.media_type, []).replace(/\d+$/, "");
    const prefixes = prefix === "file" && part.name.startsWith("pasted-text") ? ["pasted", "file"] : [prefix];
    if (prefixes.some((allowed) => token.startsWith(allowed))) mentioned.set(partIndex, token);
  }
  for (const label of mentioned.values()) used.add(label);
  // A label the text names but no attachment claimed stays unclaimed, so a
  // restored attachment never silently becomes that mention.
  for (const token of tokens) used.add(token);
  return parts.map((part, index) => {
    const restored = mentioned.get(index);
    const borrowed = part.type === "attachment" ? { borrowed: true } : {};
    if (restored) return { part, label: restored, ...borrowed };
    const label = labelFor(part, used);
    return label ? { part, label, ...borrowed } : { part, ...borrowed };
  });
}

/**
 * An edited message's attachments join the draft beside whatever is already
 * drafted, the way its text appends after the current draft instead of
 * replacing it. Existing entries keep their labels, restored ones avoid
 * those labels as well as the upload queue's, and an attachment the draft
 * already holds is not restored a second time.
 */
export function mergeRestoredDraftAttachments(
  existing: readonly DraftAttachment[],
  parts: readonly ContentPart[],
  text: string,
  taken: Iterable<string> = [],
): DraftAttachment[] {
  const held = new Set(
    existing.flatMap((entry) => (entry.part.type === "attachment" ? [entry.part.asset_id] : [])),
  );
  const labels = [...taken, ...existing.flatMap((entry) => (entry.label ? [entry.label] : []))];
  const fresh = parts.filter(
    (part) => part.type !== "attachment" || !held.has(part.asset_id),
  );
  const restored = restoreDraftAttachments(fresh, text, labels);
  return [...existing, ...restored];
}

/**
 * Keep the labels a restored pre-upload manifest carried; a missing,
 * malformed or duplicated label is replaced with the next free one, in
 * manifest order, so a label survives the composer (and the app) remounting.
 */
export function restoreUploadLabels(
  entries: readonly { name: string; mediaType?: string | null; label?: unknown }[],
): string[] {
  const used = new Set<string>();
  return entries.map((entry) => {
    if (isAttachmentLabel(entry.label) && !used.has(entry.label)) {
      used.add(entry.label);
      return entry.label;
    }
    const label = nextDraftAttachmentLabel(entry.name, entry.mediaType, used);
    used.add(label);
    return label;
  });
}

/** The references the shared token builder highlights and places on send. */
export function attachmentReferences(
  draft: readonly DraftAttachment[],
): AttachmentReference[] {
  const references: AttachmentReference[] = [];
  for (const entry of draft) {
    if (entry.label && entry.part.type === "attachment")
      references.push({ token: `@${entry.label}`, part: entry.part });
  }
  return references;
}

/** Labels `text` actually mentions, by the same token rules the send uses. */
export function mentionedAttachmentLabels(
  text: string,
  references: readonly AttachmentReference[],
): Set<string> {
  const labels = new Set<string>();
  for (const token of structuredTokens(text, new Set(), [], [], references))
    labels.add(text.slice(token.start + 1, token.end));
  return labels;
}

/**
 * The message as sent: unmentioned attachments (and any other context parts)
 * at the head in draft order, then the structured text, which already
 * carries each mentioned attachment directly after its first mention.
 */
export function assembleMessageParts(
  draft: readonly DraftAttachment[],
  structured: readonly ContentPart[],
  text: string,
  references: readonly AttachmentReference[],
): ContentPart[] {
  const mentioned = mentionedAttachmentLabels(text, references);
  const placed = new Set<string>();
  return [
    ...draft
      .filter((entry) => {
        // Only the first entry carrying a mentioned label rides after the
        // token; a duplicated label (which labeling prevents) would keep
        // its attachment at the head rather than losing it.
        if (!entry.label || !mentioned.has(entry.label) || placed.has(entry.label)) return true;
        placed.add(entry.label);
        return false;
      })
      .map((entry) => entry.part),
    ...structured,
  ];
}

/**
 * The `@` menu's attachment rows: every matching draft attachment, in draft
 * order, ahead of every other kind. `matches` is the menu's own search, run
 * over the token and the attachment's name.
 */
export function attachmentMentionRows(
  mentions: readonly AttachmentMention[],
  matches: (searchable: string) => boolean,
): AttachmentMention[] {
  const seen = new Set<string>();
  return mentions.filter((mention) => {
    if (seen.has(mention.label)) return false;
    seen.add(mention.label);
    return matches(`@${mention.label} ${mention.name}`);
  });
}
