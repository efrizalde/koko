// The pending-question sheet's detents (#599): a slim bar above the composer,
// half the screen, or nearly full. Pure geometry and snap rules so the gesture
// arbitration is testable without a device; `QuestionSheet` owns the rendering,
// the pan gesture, and the keyboard.

export type QuestionSheetDetent = "collapsed" | "half" | "full";

export const QUESTION_DETENTS: readonly QuestionSheetDetent[] = ["collapsed", "half", "full"];

/** The collapsed bar (and the sheet's always-visible header) height. */
export const QUESTION_BAR_HEIGHT = 52;

/** A drag past this many points commits to the next detent in that direction. */
const COMMIT_DRAG = 56;
/** A flick faster than this (pt/s) commits even when the drag was short. */
const COMMIT_FLICK = 700;
/** Release velocity is projected this far (seconds) when picking a detent. */
const PROJECTION_SECONDS = 0.18;

export interface QuestionSheetHeights {
  collapsed: number;
  half: number;
  full: number;
}

/**
 * Total sheet heights for each detent. Half caps at half the viewport and
 * shrinks to the content when the cards are shorter; full leaves a sliver of
 * transcript and the composer reachable. Heights never decrease across
 * detents, so a short card simply has nowhere further to grow.
 */
export function questionSheetHeights({
  viewportHeight,
  contentHeight,
  barHeight = QUESTION_BAR_HEIGHT,
}: {
  viewportHeight: number;
  /** Header plus cards, measured; 0 before the first measure. */
  contentHeight: number;
  barHeight?: number;
}): QuestionSheetHeights {
  const viewport = Math.max(viewportHeight, barHeight);
  const content = Math.max(contentHeight, barHeight);
  const half = Math.min(content, Math.max(barHeight, viewport / 2));
  const full = Math.min(content, Math.max(half, viewport - 120));
  return { collapsed: barHeight, half, full };
}

/**
 * Where a released drag lands. The release point is projected with its
 * velocity and snapped to the nearest detent, with two guarantees the nearest
 * rule alone misses: a committed drag or flick always moves at least one
 * detent in its direction (a short pull up from the bar restores the sheet
 * instead of snapping back), and a long pull can cross two detents (bar
 * straight to full, full straight to the bar).
 */
export function snapQuestionDetent({
  from,
  translationY,
  velocityY,
  heights,
}: {
  from: QuestionSheetDetent;
  /** Finger travel; negative is up (growing the sheet). */
  translationY: number;
  velocityY: number;
  heights: QuestionSheetHeights;
}): QuestionSheetDetent {
  const fromIndex = QUESTION_DETENTS.indexOf(from);
  const projected = heights[from] - translationY - velocityY * PROJECTION_SECONDS;
  let best = fromIndex;
  let bestDistance = Infinity;
  QUESTION_DETENTS.forEach((detent, index) => {
    const distance = Math.abs(heights[detent] - projected);
    // Ties break toward the direction of travel.
    if (distance < bestDistance || (distance === bestDistance && Math.sign(velocityY || translationY) === Math.sign(fromIndex - index))) {
      best = index;
      bestDistance = distance;
    }
  });
  const growing = translationY < -COMMIT_DRAG || velocityY < -COMMIT_FLICK;
  const shrinking = translationY > COMMIT_DRAG || velocityY > COMMIT_FLICK;
  if (growing && best <= fromIndex) best = fromIndex + 1;
  if (shrinking && best >= fromIndex) best = fromIndex - 1;
  // Content that fits at half has no full to grow into (the tap rule below):
  // a pull up from the bar or a flick up at half lands at half, never in a
  // full detent the same height as half, and a committed pull down from
  // that merged height reaches the bar in one gesture instead of stopping
  // at an identical half on the way.
  if (heights.full - heights.half < 24) {
    if (best === 2 && fromIndex < 2) best = 1;
    else if (best === 1 && fromIndex === 2 && shrinking) best = 0;
  }
  return QUESTION_DETENTS[Math.min(QUESTION_DETENTS.length - 1, Math.max(0, best))]!;
}

/** Tapping the header: bar to half, half to full, full back to half. When the
 *  content already fits at half there is no full to grow into, so the tap
 *  collapses instead of doing nothing. */
export function tapQuestionDetent(current: QuestionSheetDetent, heights: QuestionSheetHeights): QuestionSheetDetent {
  if (current === "collapsed") return "half";
  // A sheet left in full by content that then shrank to fit at half taps
  // straight to the bar; stopping at the identical half would be a dead tap.
  if (heights.full - heights.half < 24) return "collapsed";
  return current === "full" ? "half" : "full";
}

/** The header's accessibility expand action: one detent up, staying put when
 *  the content already fits at half and there is no taller full. */
export function expandQuestionDetent(current: QuestionSheetDetent, heights: QuestionSheetHeights): QuestionSheetDetent {
  if (current === "collapsed") return "half";
  return heights.full - heights.half < 24 ? current : "full";
}

/** The header's accessibility collapse action: one detent down, skipping a
 *  half the same height as full so one action always changes the sheet. */
export function collapseQuestionDetent(current: QuestionSheetDetent, heights: QuestionSheetHeights): QuestionSheetDetent {
  if (current === "full" && heights.full - heights.half >= 24) return "half";
  return "collapsed";
}

/**
 * A newly arrived question (or a thread switch, which remounts the sheet)
 * resets to half so it is seen; one question settling while others remain
 * must not yank the sheet out from under the reader.
 */
export function resetQuestionDetent(previousIds: readonly string[], nextIds: readonly string[]): QuestionSheetDetent | null {
  const previous = new Set(previousIds);
  return nextIds.some((id) => !previous.has(id)) ? "half" : null;
}

/** Scrolling the transcript yields the screen to it: collapse, unless already there. */
export function scrollCollapseDetent(current: QuestionSheetDetent): QuestionSheetDetent | null {
  return current === "collapsed" ? null : "collapsed";
}

/**
 * Android Back while the sheet is up: collapse it and stay in the thread,
 * never answer or cancel the question. Already collapsed returns null, so
 * Back falls through to leaving the thread as usual.
 */
export function backCollapseDetent(current: QuestionSheetDetent): QuestionSheetDetent | null {
  return current === "collapsed" ? null : "collapsed";
}

/** Pulling the sheet body down past its top chains into a collapse, once the
 *  pull passes the same commit distance as a header drag. A smaller bounce
 *  settles back into the card. */
export function overscrollCollapseDetent(current: QuestionSheetDetent, offsetY: number): QuestionSheetDetent | null {
  return current !== "collapsed" && offsetY <= -COMMIT_DRAG ? "collapsed" : null;
}

/** The same body pull on Android, where the scroll view never reports a
 *  negative offset: `pullY` is the finger travel measured only while the
 *  body already sits at its top, so scrolling back to the top and stopping
 *  there never collapses the sheet. The commit distance matches the header
 *  drag and the overscroll pull. */
export function bodyPullCollapseDetent(current: QuestionSheetDetent, pullY: number): QuestionSheetDetent | null {
  return current !== "collapsed" && pullY >= COMMIT_DRAG ? "collapsed" : null;
}
