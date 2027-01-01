// The chat composer's layout and icon rules, kept pure so they are testable
// without React Native.
import { baseMediaType, isPdfAttachment, isTextAttachment } from "../../../../packages/koko-client/src/mediaTypes.ts";
import type { IconName } from "../ui/icons";

export type ComposerHeightCaps = {
  inputMaxHeight: number;
  trayMaxHeight: number;
};

const FALLBACK_VIEWPORT = 800;
const MIN_INPUT = 44;
const MAX_INPUT = 180;
const MIN_TRAY = 48;
const MAX_TRAY = 160;
/** The controls row plus the card's vertical padding: space the caps never claim. */
const FIXED_CHROME = 60;
/** Share of the space above the keyboard the editor and attachment tray may use. */
const COMPOSER_SHARE = 0.55;
/** The editor's share of that budget; the tray takes the rest. */
const INPUT_SHARE = 0.55;

/**
 * Height caps for the editor and the attachment tray. At rest they match the
 * full phone caps; with the keyboard open they shrink together so the composer
 * stays inside the visible area and the transcript keeps a readable strip.
 */
export function composerHeightCaps(
  viewportHeight: number,
  keyboardHeight: number,
): ComposerHeightCaps {
  const viewport =
    Number.isFinite(viewportHeight) && viewportHeight > 0
      ? viewportHeight
      : FALLBACK_VIEWPORT;
  const keyboard =
    Number.isFinite(keyboardHeight) && keyboardHeight > 0 ? keyboardHeight : 0;
  const available = Math.max(0, viewport - keyboard);
  const budget = Math.max(
    0,
    Math.round(available * COMPOSER_SHARE) - FIXED_CHROME,
  );
  const inputMaxHeight = Math.max(
    MIN_INPUT,
    Math.min(MAX_INPUT, Math.round(budget * INPUT_SHARE)),
  );
  const trayMaxHeight = Math.max(
    MIN_TRAY,
    Math.min(MAX_TRAY, budget - inputMaxHeight),
  );
  return { inputMaxHeight, trayMaxHeight };
}

/**
 * Widest a named attachment chip may grow: the page gutter, the card inset and
 * a thumbnail beside it stay on screen on narrow phones.
 */
export function attachmentChipMaxWidth(windowWidth: number): number {
  const width =
    Number.isFinite(windowWidth) && windowWidth > 0 ? windowWidth : 360;
  return Math.max(160, Math.min(300, width - 72));
}

/**
 * A chip file name split so its extension survives truncation: the stem
 * shrinks with an ellipsis and the extension stays whole, so a long
 * `quarterly-report-final.pdf` never reads as a nameless stub. Only a
 * short trailing extension splits off. A dotfile (`.env`), a trailing
 * dot, a dot in a folder name, or a long dotted suffix stays one name
 * and truncates as before.
 */
export function chipFileName(name: string): { stem: string; extension: string } {
  const base = Math.max(name.lastIndexOf("/"), name.lastIndexOf("\\")) + 1;
  const dot = name.lastIndexOf(".");
  const extension = dot > base ? name.slice(dot) : "";
  if (!extension || extension.length > 12 || dot === name.length - 1)
    return { stem: name, extension: "" };
  return { stem: name.slice(0, dot), extension };
}

/** Folded pastes are not attachments, so they do not show the attachment budget. */
export function showAttachmentBudget(
  attachmentCount: number,
  uploadCount: number,
): boolean {
  return attachmentCount > 0 || uploadCount > 0;
}

type PartLike = {
  type: string;
  name?: string | null;
  media_type?: string | null;
};

/** The leading glyph for a draft chip or attachment. */
export function draftPartIcon(part: PartLike, stale = false): IconName {
  if (stale) return "exclamationmark.triangle";
  switch (part.type) {
    case "thread_reference":
      return "text.bubble";
    case "pull_request_reference":
      return "arrow.triangle.pull";
    case "skill":
      return "sparkles";
    case "file_mention":
      return "doc.plaintext";
    case "attachment": {
      const name = part.name ?? "";
      const mediaType = part.media_type ?? "";
      if (isTextAttachment(name, mediaType) || isPdfAttachment(name, mediaType)) return "doc.plaintext";
      if (baseMediaType(mediaType).startsWith("image/")) return "photo";
      return "paperclip";
    }
    default:
      return "paperclip";
  }
}

/** The small corner glyph on an attachment chip. */
export function draftPartOverlayIcon(
  part: PartLike,
  stale = false,
): IconName {
  if (stale) return "exclamationmark.arrow.triangle.2.circlepath";
  if (
    part.type === "attachment" &&
    (isTextAttachment(part.name ?? "", part.media_type) || isPdfAttachment(part.name ?? "", part.media_type))
  )
    return "doc.plaintext";
  return "xmark";
}

/**
 * The composer's spoken name. A reason the thread cannot take a message
 * (read-only, finished subagent, moved, inbound record) otherwise lives only
 * in the placeholder, which a screen reader does not reliably speak, so the
 * reason rides the input's accessible name next to the plain Message label.
 */
export function composerInputLabel(
  running: boolean,
  reason?: string,
): string {
  const base = running ? "Follow-up message" : "Message";
  const text = reason?.trim();
  if (!text) return base;
  return `${base}. ${/[.!?]$/.test(text) ? text : `${text}.`}`;
}
