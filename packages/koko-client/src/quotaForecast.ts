// Words for the daemon's quota forecast across accounts. The daemon does the
// pool math; desktop and mobile draw the same lines from these, so an
// estimate always reads as one and never as an exact amount to spend.
import type { ProviderKind, QuotaForecast, QuotaHeadline, QuotaPool, QuotaUnlock, RecoveryWave, UseBeforeReset } from "./types.ts";
import { compareLimits, limitLabel } from "./limitLabel.ts";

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

// A reading the client cannot read has no line to show: NaN slips past the
// clamps in `percent` and every time comparison, and an endless time would
// count down from forever. Unreadable pools and headlines drop out, and an
// unreadable wave or unlock drops off the pool that carried it.
const readableWave = (wave: RecoveryWave): boolean =>
  Number.isFinite(wave.at) && wave.at > 0 && wave.accounts.length > 0
  && Number.isFinite(wave.remaining_before) && Number.isFinite(wave.remaining_after);

const readableUnlock = (unlock: QuotaUnlock): boolean =>
  Number.isFinite(unlock.at) && unlock.at > 0
  && Number.isFinite(unlock.remaining_after) && Number.isFinite(unlock.cycle_remaining);

/** The pool with its unreadable waves and unlock removed, or null when its own level cannot be read. */
function readablePool(pool: QuotaPool): QuotaPool | null {
  if (!Number.isFinite(pool.remaining_percent) || !pool.members.length) return null;
  const waves = pool.waves?.filter(readableWave);
  const unlock = pool.unlock && readableUnlock(pool.unlock) ? pool.unlock : undefined;
  if (waves?.length === pool.waves?.length && unlock === pool.unlock) return pool;
  return { ...pool, waves, unlock };
}

/** The headline with its unreadable waves removed, or null when its own numbers cannot be read. */
function readableHeadline(headline: QuotaHeadline): QuotaHeadline | null {
  if (!Number.isFinite(headline.remaining_percent) || !Number.isInteger(headline.accounts) || headline.accounts < 1
    || !Number.isFinite(headline.pools_compared)) return null;
  const waves = headline.waves?.filter(readableWave);
  return waves?.length === headline.waves?.length ? headline : { ...headline, waves };
}

/** The pools worth a pooled line: more than one account, or an unlock countdown to show. */
export function forecastPools(forecast: QuotaForecast | null | undefined): QuotaPool[] {
  return (forecast?.pools ?? [])
    .map(readablePool)
    .filter((pool): pool is QuotaPool => !!pool && (pool.members.length > 1 || !!pool.unlock));
}

/** Which pools a provider shows when its model readings differ from its all-models ones. */
export type ForecastView = "all_models" | "by_model";

export const FORECAST_VIEW_LABELS: Record<ForecastView, string> = { all_models: "All models", by_model: "By model" };

/** One provider's part of the pooled view. */
export interface ProviderForecast {
  provider: ProviderKind;
  /** Shown when more than one pool competed or the pool spans accounts. */
  headline: QuotaHeadline | null;
  /** Offer the all-models and by-model views. */
  split: boolean;
  allModels: QuotaPool[];
  byModel: QuotaPool[];
}

/**
 * The pooled view per provider. Model-scoped pools get their own view only
 * where the daemon found their readings differ; elsewhere they repeat the
 * all-models numbers and are folded away, unless the provider has no
 * all-models reading at all.
 */
export function forecastProviders(forecast: QuotaForecast | null | undefined): ProviderForecast[] {
  const providers = new Map<ProviderKind, ProviderForecast>();
  const entry = (provider: ProviderKind) => {
    let found = providers.get(provider);
    if (!found) {
      found = { provider, headline: null, split: (forecast?.split_views ?? []).includes(provider), allModels: [], byModel: [] };
      providers.set(provider, found);
    }
    return found;
  };
  for (const raw of forecast?.headlines ?? []) {
    const headline = readableHeadline(raw);
    if (headline && (headline.pools_compared > 1 || headline.accounts > 1)) entry(headline.provider).headline = headline;
  }
  // Readable pools decide the fold, not pooled-line eligibility: a readable
  // single-account all-models pool still folds scoped pools away, but an
  // unreadable one must not hide a readable scoped pool.
  const readable = (forecast?.pools ?? []).map(readablePool).filter((pool): pool is QuotaPool => !!pool);
  const scopedOnly = new Set(readable.map((pool) => pool.provider));
  for (const pool of readable) if (!pool.scope) scopedOnly.delete(pool.provider);
  for (const pool of forecastPools(forecast)) {
    const target = entry(pool.provider);
    if (!pool.scope) target.allModels.push(pool);
    else if (target.split || scopedOnly.has(pool.provider)) target.byModel.push(pool);
  }
  const minutes = (pool: QuotaPool) => Number.isFinite(pool.window_minutes) ? pool.window_minutes : Number.MAX_VALUE;
  for (const target of providers.values()) target.byModel.sort((a, b) => (a.scope ?? "").localeCompare(b.scope ?? "") || minutes(a) - minutes(b) || compareLimits({ name: a.window, window_minutes: a.window_minutes }, { name: b.window, window_minutes: b.window_minutes }));
  return [...providers.values()].filter((target) => target.headline || target.allModels.length || target.byModel.length);
}

/** The pools to draw for a provider in the chosen view. */
export function providerPools(target: ProviderForecast, view: ForecastView): QuotaPool[] {
  if (!target.split) return [...target.allModels, ...target.byModel];
  return view === "by_model" ? target.byModel : target.allModels;
}

/** A pool's plain label: its window name through the shared limit words. */
export function poolLabel(pool: Pick<QuotaPool, "window" | "window_minutes">): string {
  return limitLabel({ name: pool.window, window_minutes: pool.window_minutes });
}

/** "Most left: Weekly, about 52% across 2 accounts". */
export function headlineLabel(headline: QuotaHeadline): string {
  const across = headline.accounts === 1 ? "on 1 account" : `across ${headline.accounts} accounts`;
  return `Most left: ${poolLabel(headline)}, ${percent(headline.remaining_percent, headline.estimated)} ${across}`;
}

/** The next wave for the headline pool, if one is coming. */
export function headlineNextLabel(headline: QuotaHeadline, nowMs: number): string | null {
  const next = (headline.waves ?? []).find((wave) => readableWave(wave) && wave.at * 1000 > nowMs);
  return next ? waveLabel(next, headline, nowMs) : null;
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
  return `${when} at ${percent(unlock.remaining_after, pool.estimated)} · ${limitLabel({ name: unlock.cycle_window })} still has ${percent(unlock.cycle_remaining, pool.estimated)} left`;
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
  // A hint whose reset already passed is stale, and one with unreadable
  // numbers has nothing honest to say. Both drop out before the cap, so a
  // later readable hint still gets its place.
  const soonest = (hints ?? [])
    .filter((hint) => Number.isFinite(hint.resets_at) && hint.resets_at * 1000 > nowMs && Number.isFinite(hint.unused_percent))
    .slice(0, 3);
  if (!soonest.length) return null;
  const parts = soonest.map((hint) => `${name(hint)} ${limitLabel({ name: hint.window })} resets in ${duration(hint.resets_at - nowMs / 1000)} with ${percent(hint.unused_percent, true)} unused`);
  return `Use it before it resets: ${parts.join("; ")}.`;
}
