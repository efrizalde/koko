// Which of one message's parts page together in the attachment preview, and
// when a drag pages instead of zooming, scrolling, or dismissing. Pure rules
// so the grouping and the gesture thresholds are testable without a device.
//
// Grouping verdict: one message's previewable attachments (images and text
// files) in message order. Composer attachments keep their single preview
// (removing one mid-page would renumber the set under the finger), and parts
// with no preview today (audio, binary files) stay out rather than gaining a
// blank page.
import { baseMediaType, isPdfAttachment, isTextAttachment } from "../../../../packages/koko-client/src/mediaTypes.ts";

/** The part shapes the pager reads; the full part type lives in the client package. */
export type PagerPart =
  | { type: "image" }
  | { type: "media"; media: { mime: string } }
  | { type: "attachment"; name: string; media_type: string }
  | { type: string };

export type PagerItem = {
  /** Index into the message's parts, so opening any item starts at that item. */
  partIndex: number;
  kind: "image" | "text" | "pdf";
  name: string;
};

/** The message's previewable attachments, in message order. */
export function previewableAttachments(parts: readonly PagerPart[]): PagerItem[] {
  const items: PagerItem[] = [];
  parts.forEach((part, partIndex) => {
    if (part.type === "image") items.push({ partIndex, kind: "image", name: "Attached image" });
    else if (part.type === "media" && "media" in part && baseMediaType(part.media.mime).startsWith("image/"))
      items.push({ partIndex, kind: "image", name: "Attached image" });
    else if (part.type === "media" && "media" in part && isPdfAttachment("", part.media.mime))
      items.push({ partIndex, kind: "pdf", name: "Document.pdf" });
    else if (part.type === "attachment" && "name" in part && "media_type" in part) {
      if (baseMediaType(part.media_type).startsWith("image/"))
        items.push({ partIndex, kind: "image", name: part.name });
      else if (isPdfAttachment(part.name, part.media_type))
        items.push({ partIndex, kind: "pdf", name: part.name });
      else if (isTextAttachment(part.name, part.media_type))
        items.push({ partIndex, kind: "text", name: part.name });
    }
  });
  return items;
}

/** Where a part sits in the page set, or -1 when it does not page. */
export function pagerPosition(items: readonly PagerItem[], partIndex: number): number {
  return items.findIndex((item) => item.partIndex === partIndex);
}

/** The page a step lands on, clamped at both ends; null when it would not move. */
export function pageTarget(current: number, delta: number, count: number): number | null {
  const next = Math.min(count - 1, Math.max(0, current + delta));
  return next === current ? null : next;
}

/** "2 of 5" while paging; a single attachment shows no position, as today. */
export function positionLabel(current: number, count: number): string | null {
  return count > 1 ? `${current + 1} of ${count}` : null;
}

// A page swipe must travel, or flick, clearly sideways. The image viewer's
// worklet reads these same numbers, so the tested rule is the shipped rule.
export const PAGE_SWIPE_MIN_X = 64;
export const PAGE_SWIPE_FLICK_X = 24;
export const PAGE_SWIPE_FLICK_VELOCITY = 700;
/** Past this scale a drag pans the zoomed image; it never pages. */
export const PAGE_MAX_SCALE = 1.01;

/**
 * The page step a finished drag asks for: -1, 0, or 1. Zoomed drags pan,
 * vertical drags dismiss or scroll, and short slow sideways drags settle
 * back; only a clear sideways travel or flick pages (left for next).
 */
export function swipePageStep({
  translationX,
  translationY,
  velocityX,
  scale = 1,
}: {
  translationX: number;
  translationY: number;
  velocityX: number;
  scale?: number;
}): -1 | 0 | 1 {
  if (scale > PAGE_MAX_SCALE) return 0;
  const sideways = Math.abs(translationX);
  if (sideways <= Math.abs(translationY)) return 0;
  const travelled = sideways >= PAGE_SWIPE_MIN_X;
  const flicked =
    sideways >= PAGE_SWIPE_FLICK_X &&
    Math.abs(velocityX) >= PAGE_SWIPE_FLICK_VELOCITY &&
    Math.sign(velocityX) === Math.sign(translationX);
  if (!travelled && !flicked) return 0;
  return translationX < 0 ? 1 : -1;
}
