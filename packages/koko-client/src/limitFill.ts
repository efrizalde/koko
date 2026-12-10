// How a plan limit's bar or ring fills: by the share used, or by the share
// remaining. Desktop and mobile draw the same bars from these rules; only the
// persisted choice and each platform's starting direction differ. The fill is
// the only thing the choice moves: labels, screen-reader text and the warning
// tones all keep reading the same underlying used share in both modes.

export type LimitFillMode = "used" | "remaining";

/** A saved choice, or the platform's starting direction when nothing valid was saved. */
export function normalizeLimitFillMode(value: unknown, fallback: LimitFillMode): LimitFillMode {
  return value === "used" || value === "remaining" ? value : fallback;
}

function clampPercent(percent: number): number {
  return Math.min(100, Math.max(0, percent));
}

/** How much of the bar is filled, 0–100; null when the used share is unknown. */
export function limitFillPercent(used: number | null, mode: LimitFillMode): number | null {
  if (used === null || !Number.isFinite(used)) return null;
  const clamped = clampPercent(used);
  return mode === "used" ? clamped : 100 - clamped;
}

/**
 * Where the even-pace tick sits on the filled bar, 0–100. `evenLeft` is the
 * share of the window still to come, so a remaining-fill bar marks it as-is
 * and a used-fill bar marks the share of the window already past.
 */
export function limitPaceTickPercent(evenLeft: number, mode: LimitFillMode): number {
  const clamped = clampPercent(evenLeft);
  return mode === "used" ? 100 - clamped : clamped;
}

/** Both readings at once, whichever way the bar fills: "38% used · 62% left". */
export function limitDualLabel(used: number): string {
  const rounded = Math.round(clampPercent(used));
  return `${rounded}% used · ${100 - rounded}% left`;
}

/** The same pair in words, for screen readers: "38 percent used, 62 percent left". */
export function limitScreenReaderText(used: number): string {
  const rounded = Math.round(clampPercent(used));
  return `${rounded} percent used, ${100 - rounded} percent left`;
}
