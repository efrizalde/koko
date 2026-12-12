// Words for the daemon's quota forecast across accounts. The daemon does the
// pool math; desktop and mobile draw the same lines from these, so an
// estimate always reads as one and never as an exact amount to spend.
import type { QuotaForecast, QuotaPool, QuotaUnlock, RecoveryWave, UseBeforeReset } from "./types.ts";

function duration(seconds: number): string {
  const minutes = Math.max(1, Math.round(seconds / 60));
  if (minutes < 60) return `${minutes}m`;
  if (minutes < 24 * 60) return `${Math.floor(minutes / 60)}h ${minutes % 60}m`;
  return `${Math.floor(minutes / 1440)}d ${Math.floor((minutes % 1440) / 60)}h`;
}

function percent(value: number, estimated: boolean): string {
  const rounded = Math.round(Math.min(100, Math.max(0, value)));
  return estimated ? `about ${rounded}%` : `${rounded}%`;
}

function capitalize(text: string): string {
  return text.charAt(0).toUpperCase() + text.slice(1);
}

/** The pools worth a pooled line: more than one account, or an unlock countdown to show. */
export function forecastPools(forecast: QuotaForecast | null | undefined): QuotaPool[] {
  return (forecast?.pools ?? []).filter((pool) => pool.members.length > 1 || !!pool.unlock);
}

/** "About 52% left across 3 accounts", with the estimate named. */
export function poolLevelLabel(pool: QuotaPool): string {
  const count = pool.members.length;
  const across = count === 1 ? "on 1 account" : `across ${count} accounts`;
  return `${capitalize(percent(pool.remaining_percent, pool.estimated))} left ${across}`;
}

/** Why the level is or isn't exact. */
export function poolBasisLabel(pool: QuotaPool): string {
  if (!pool.estimated) return "Weighted by measured capacity";
  return pool.members.some((member) => member.capacity === "plan")
    ? "Estimate: weighted by plan size"
    : "Estimate: each account weighted the same";
}

/** "In 2h 10m, 2 accounts reset: about 55% → 95%". Levels assume nothing else is spent. */
export function waveLabel(wave: RecoveryWave, pool: Pick<QuotaPool, "estimated">, nowMs: number): string {
  const when = wave.at * 1000 <= nowMs ? "Now" : `In ${duration(wave.at - nowMs / 1000)}`;
  const who = wave.accounts.length === 1 ? "1 account resets" : `${wave.accounts.length} accounts reset`;
  return `${when}, ${who}: ${percent(wave.remaining_before, pool.estimated)} → ${percent(wave.remaining_after, pool.estimated)}`;
}

/** The countdown for exhausted short windows while the longer window still has room. */
export function unlockLabel(unlock: QuotaUnlock, pool: Pick<QuotaPool, "estimated">, nowMs: number): string {
  const when = unlock.at * 1000 <= nowMs ? "Opening now" : `Opens in ${duration(unlock.at - nowMs / 1000)}`;
  return `${when} at ${percent(unlock.remaining_after, pool.estimated)} · ${unlock.cycle_window} still has ${percent(unlock.cycle_remaining, pool.estimated)} left`;
}

/** Said once under a pool with a spent window: it waits for its reset, unlike a short rate limit. */
export function exhaustedNote(pool: QuotaPool): string | null {
  const spent = pool.members.filter((member) => member.exhausted).length;
  if (!spent) return null;
  return spent === 1 ? "1 account is used up until its reset; retrying won't bring it back sooner." : `${spent} accounts are used up until their resets; retrying won't bring them back sooner.`;
}

/**
 * The plain "use it before it resets" hint, naming at most the three soonest
 * windows the daemon found. `name` turns a hint into the account's name.
 */
export function useBeforeResetLabel(hints: UseBeforeReset[] | null | undefined, name: (hint: UseBeforeReset) => string, nowMs: number): string | null {
  const soonest = (hints ?? []).slice(0, 3);
  if (!soonest.length) return null;
  const parts = soonest.map((hint) => `${name(hint)} ${hint.window} resets in ${duration(hint.resets_at - nowMs / 1000)} with about ${Math.round(hint.unused_percent)}% unused`);
  return `Use it before it resets: ${parts.join("; ")}.`;
}
