// Pure two-pane layout math (#660). Keep this file free of React and native
// imports so it stays unit-testable.
//
// The split threshold is derived from the widths that must genuinely fit
// instead of a fixed tablet width: the narrowest usable thread list beside
// the narrowest readable conversation, measured on the safe-area size after
// insets. A foldable opened flat, a small tablet, or a split-screen window in
// that band gets the two panes; below it (or with too little safe height, or
// a system hinge/separator dividing the window) the single-column stack
// returns. The wider tier keeps its old threshold: the inspector column, the
// settings rail, and full-height sheets only appear where they already did.

/** Narrowest thread list that stays usable in the narrow split band. */
export const LIST_MIN_WIDTH = 224;
/** Narrowest readable conversation beside the list (the detail floor). */
export const CONVERSATION_MIN_WIDTH = 360;
/** Derived split threshold on safe-area width: list plus conversation. */
export const SPLIT_MIN_WIDTH = LIST_MIN_WIDTH + CONVERSATION_MIN_WIDTH;
/** Minimum safe-area height for two panes; shorter windows stack. */
export const SPLIT_MIN_SAFE_HEIGHT = 400;
/** Safe-area width where the wider tier (inspector, settings rail) begins. */
export const WIDE_MIN_WIDTH = 700;

export const SIDEBAR_DEFAULT_WIDTH = 300;
/** Preferred-width floor the resize handle can reach where there is room. */
export const SIDEBAR_MIN_WIDTH = 248;
export const SIDEBAR_MAX_WIDTH = 440;

export type SplitLayoutInput = {
  width: number;
  height: number;
  insets: { left: number; right: number; top: number; bottom: number };
  /** The remembered sidebar width, before any narrow-band squeeze. */
  preferredSidebarWidth: number;
  /** A system hinge or separator divides the window. */
  hasSeparator?: boolean;
};

export type SplitLayout = {
  /** Two panes fit: list beside conversation. */
  regular: boolean;
  /** The wider tier fits (inspector column, settings rail, full sheets). */
  wide: boolean;
  safeWidth: number;
  safeHeight: number;
  /**
   * The list width to render. In the narrow band it narrows below the
   * preferred width to fit, floored so a fractional window width can never
   * squeeze the conversation under its minimum.
   */
  sidebarWidth: number;
  /** Conversation width left beside the list, on the safe-area width. */
  conversationWidth: number;
  /** Bounds the resize handle can actually reach at this window size. */
  resizeMinWidth: number;
  resizeMaxWidth: number;
  /** False when the handle has no adjustment range and must hide. */
  resizeAdjustable: boolean;
};

const finite = (v: number) => (Number.isFinite(v) ? v : 0);
const clamp = (v: number, lo: number, hi: number) =>
  Math.max(lo, Math.min(hi, v));

export function planSplitLayout(input: SplitLayoutInput): SplitLayout {
  const safeWidth = Math.max(
    0,
    finite(input.width) - finite(input.insets.left) - finite(input.insets.right),
  );
  const safeHeight = Math.max(
    0,
    finite(input.height) - finite(input.insets.top) - finite(input.insets.bottom),
  );
  const regular =
    !input.hasSeparator &&
    safeWidth >= SPLIT_MIN_WIDTH &&
    safeHeight >= SPLIT_MIN_SAFE_HEIGHT;
  const wide = safeWidth >= WIDE_MIN_WIDTH;
  const preferred = clamp(
    finite(input.preferredSidebarWidth) || SIDEBAR_DEFAULT_WIDTH,
    SIDEBAR_MIN_WIDTH,
    SIDEBAR_MAX_WIDTH,
  );
  // The widest the list may grow without squeezing the conversation under
  // its minimum, floored for the same fractional-width reason.
  const resizeMaxWidth = Math.min(
    SIDEBAR_MAX_WIDTH,
    Math.floor(safeWidth - CONVERSATION_MIN_WIDTH),
  );
  const sidebarWidth = regular
    ? Math.floor(
        clamp(preferred, LIST_MIN_WIDTH, Math.max(LIST_MIN_WIDTH, resizeMaxWidth)),
      )
    : preferred;
  return {
    regular,
    wide,
    safeWidth,
    safeHeight,
    sidebarWidth,
    conversationWidth: safeWidth - sidebarWidth,
    resizeMinWidth: SIDEBAR_MIN_WIDTH,
    resizeMaxWidth,
    // A range exists only when the handle can move the rendered list: at the
    // narrowest split widths the squeeze cap sits at or below the handle's
    // floor, so every drag would land on the same rendered width.
    resizeAdjustable: regular && resizeMaxWidth > SIDEBAR_MIN_WIDTH,
  };
}
