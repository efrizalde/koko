// The even-pace mark on a plan limit's bar: how much of the window is still to come, and whether spending is ahead
// of it. Desktop and mobile draw the same mark and words from this.
import type { ProviderUsage } from "./types.ts";

type PaceLimit = Pick<NonNullable<ProviderUsage["limits"]>[number], "used_percent" | "window_minutes" | "resets_at">;

function duration(ms: number): string {
  const minutes = Math.max(1, Math.round(ms / 60_000));
  if (minutes < 60) return `${minutes}m`;
  if (minutes < 24 * 60) return `${Math.floor(minutes / 60)}h ${minutes % 60}m`;
  return `${Math.floor(minutes / 1440)}d ${Math.floor((minutes % 1440) / 60)}h`;
}

export type LimitPace = {
  /** Share of the window still to come, 0–100: where even spending would leave the bar. */
  evenLeft: number;
  /** Short status: "12% in reserve", "Runs out in 3h 10m", "Limit reached". */
  label: string;
  /** True when, at this rate, the limit runs out before it resets. */
  short: boolean;
};

/**
 * Compare usage with time: a window that is 40% through and 30% used is 10
 * points in reserve. When spending outruns the window, project when the
 * limit runs out at the current rate. Needs a window length and reset time,
 * and skips the first 5% of a window, where one turn swings the projection.
 */
export function limitPace(limit: PaceLimit, now: number): LimitPace | null {
  const used = Number.isFinite(limit.used_percent) ? Math.min(100, Math.max(0, limit.used_percent)) : null;
  if (used === null || !limit.window_minutes || limit.resets_at == null) return null;
  const windowMs = limit.window_minutes * 60_000;
  const remainingMs = limit.resets_at * 1000 - now;
  // An unreadable window or reset time has no pace to mark: NaN slips past
  // every comparison below, and an endless window reads as fully elapsed.
  if (!Number.isFinite(windowMs) || windowMs <= 0 || !Number.isFinite(remainingMs) || remainingMs <= 0 || remainingMs > windowMs) return null;
  const elapsed = 1 - remainingMs / windowMs;
  if (elapsed < 0.05) return null;
  const evenLeft = (1 - elapsed) * 100;
  if (used >= 100) return { evenLeft, label: "Limit reached", short: true };
  const reserve = Math.round(elapsed * 100 - used);
  const msToFull = used > 0 ? (100 - used) / (used / (elapsed * windowMs)) : Number.POSITIVE_INFINITY;
  if (msToFull < remainingMs) return { evenLeft, label: `Runs out in ${duration(msToFull)}`, short: true };
  return { evenLeft, label: reserve > 0 ? `${reserve}% in reserve` : "On pace", short: false };
}
