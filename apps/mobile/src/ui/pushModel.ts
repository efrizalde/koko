// Android push motion, as pure numbers. The native stack runs the slide
// (`ios_from_right` in react-native-screens, already installed); this model
// pins the frame it should draw and the page-settle rule, so both stay
// testable without a device. Sheets keep their own presentation and never
// pass through here.

export type PushArrival = "push" | "fade" | "instant";

/** How long the Android push slide runs. Settle timers match this. */
export const PUSH_DURATION_MS = 320;

/** Reduce Motion replaces the slide with a short cross-fade. */
export const REDUCED_FADE_MS = 150;

/** Stack animation length for an arrival, slide or reduced fade. */
export function pushDurationMs(reducedMotion: boolean): number {
  return reducedMotion ? REDUCED_FADE_MS : PUSH_DURATION_MS;
}

/** Covered page drift, as a share of the page width. */
export const COVERED_DRIFT = 0.3;
/** Veil over the covered page at full cover. Light, never a scrim. */
export const COVERED_VEIL = 0.15;

const clamp01 = (value: number) =>
  Number.isFinite(value) ? Math.min(1, Math.max(0, value)) : 0;

export interface PushFrame {
  /** Incoming page offset from its settled place. */
  incomingX: number;
  /** Covered page offset from its settled place. */
  coveredX: number;
  /** Veil opacity over the covered page. */
  veilOpacity: number;
  /** Incoming page opacity. Travel arrivals stay opaque. */
  incomingOpacity: number;
}

/**
 * One frame of a push at `progress` (0 covered page alone, 1 settled).
 * Reduced Motion and fade arrivals cross-fade in place. An instant arrival
 * is settled at every progress. A page that leaves without a settled close
 * is removed by the stack, so the covered page returns to progress 0 here,
 * never a stuck covered pose.
 */
export function pushFrame(
  progress: number,
  width: number,
  arrival: PushArrival = "push",
  reducedMotion = false,
): PushFrame {
  const p = clamp01(progress);
  const w = Number.isFinite(width) && width > 0 ? width : 0;
  if (arrival === "instant") {
    return { incomingX: 0, coveredX: 0, veilOpacity: 0, incomingOpacity: 1 };
  }
  if (arrival === "fade" || reducedMotion) {
    return { incomingX: 0, coveredX: 0, veilOpacity: 0, incomingOpacity: p };
  }
  return {
    incomingX: (1 - p) * w,
    coveredX: 0 - COVERED_DRIFT * w * p,
    veilOpacity: COVERED_VEIL * p,
    incomingOpacity: 1,
  };
}

/**
 * Stack animation for a pushed page. Android slides like iOS, iOS keeps its
 * native push, Reduce Motion cross-fades on both. Sheet and instant routes
 * override this in their own options.
 */
export function pushAnimation(
  platform: string,
  reducedMotion: boolean,
): "ios_from_right" | "fade" | "default" {
  if (reducedMotion) return "fade";
  return platform === "android" ? "ios_from_right" : "default";
}

/**
 * Edge swipe release: velocity decides, with distance as the slow-drag
 * fallback. A fast flick back commits from a short drag. A fast flick
 * toward the page cancels even past halfway.
 */
export function edgeSwipeCommits(
  translationX: number,
  velocityX: number,
  width: number,
): boolean {
  if (!Number.isFinite(translationX) || width <= 0) return false;
  const velocity = Number.isFinite(velocityX) ? velocityX : 0;
  if (velocity > 500) return translationX > 12;
  if (velocity < -500) return false;
  return translationX > width / 2;
}

/**
 * Rows in the first screenful, plus one so the fold never shows a gap.
 * Chrome is the header and controls above the list.
 */
export function firstScreenRowCount(
  viewportHeight: number,
  rowHeight: number,
  chromeHeight = 0,
): number {
  if (!Number.isFinite(viewportHeight) || !Number.isFinite(rowHeight)) return 1;
  if (viewportHeight <= 0 || rowHeight <= 0) return 1;
  const chrome = Number.isFinite(chromeHeight) ? Math.max(0, chromeHeight) : 0;
  const usable = Math.max(rowHeight, viewportHeight - chrome);
  return Math.max(1, Math.ceil(usable / rowHeight) + 1);
}

export type PageSettleEvent =
  | "landed"
  | "fade-complete"
  | "back-swipe"
  | "system-back"
  | "replace";

/**
 * Page settle is one-way. An instant arrival starts settled. A push or fade
 * settles when it lands. A back swipe, system back, or replace during the
 * slide never un-settles a page, and a page still sliding when it leaves
 * settles at once so deferred rows are never held for a page that is gone.
 */
export function initialPageSettled(arrival: PushArrival): boolean {
  return arrival === "instant";
}

export function nextPageSettled(
  settled: boolean,
  event: PageSettleEvent,
): boolean {
  if (settled) return true;
  return (
    event === "landed" ||
    event === "fade-complete" ||
    event === "system-back" ||
    event === "replace"
  );
}

/**
 * The stack reports a finished transition, closing or not. A page that
 * lands settles then, at the real end of the slide rather than a timer
 * started at mount. A page that finishes closing settles too, so deferred
 * work is never held for a page that is gone.
 */
export function pageSettleEventForTransition(
  closing: boolean,
): PageSettleEvent {
  return closing ? "system-back" : "landed";
}

/** Rows drawn now: the first screenful until settled, then all of them. */
export function visibleRowCount(
  total: number,
  firstScreen: number,
  settled: boolean,
): number {
  const count = Math.max(0, Math.floor(total));
  if (settled) return count;
  return Math.min(count, Math.max(0, Math.floor(firstScreen)));
}
