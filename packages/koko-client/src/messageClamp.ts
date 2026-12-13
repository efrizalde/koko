// Long user messages (#286): a pasted wall of text clamps to a line budget in
// the transcript, with a fade and a Show more / Show less toggle, so the
// agent's reply stays in reach. The budget is in rendered lines, never
// characters: wrapping, window width, and font size decide what is tall.
// Both clients share the budget and the overflow test; each measures its own
// rendered text (desktop from layout bounds, mobile from a line count) and
// only offers the toggle when the message truly runs past the budget.

/** Lines a user's own message may take before it clamps. Generous on purpose:
 *  a detailed prompt stays whole; only a wall of text folds. */
export const USER_MESSAGE_CLAMP_LINES = 12;

/** Lines a subagent thread's machine-written prompt may take before it clamps. */
export const SUBAGENT_PROMPT_CLAMP_LINES = 6;

/** The clamped height for `lines` at `lineHeight`. */
export const clampHeight = (lineHeight: number, lines: number): number => lineHeight * lines;

/**
 * Whether rendered content of `contentHeight` runs past the line budget.
 * A message that lands exactly on the budget is whole, not clamped: the
 * half-line tolerance absorbs per-line rounding (a fractional line height
 * measured a hair over, twelve times), so the toggle never appears only to
 * expand to the same height. One real line past the budget still clamps.
 */
export function clampOverflows(contentHeight: number, lineHeight: number, lines: number): boolean {
  return contentHeight > clampHeight(lineHeight, lines) + lineHeight / 2;
}

/** Whether a measured line count runs past the budget (mobile's text layout). */
export function clampLinesOverflow(measuredLines: number, lines: number): boolean {
  return measuredLines > lines;
}
