// One error card per failure: when the limit panel above the composer is
// showing a quota/rate-limit failure (or the wait for it to reset), the
// trailing transcript error for that same failure is the duplicate, and only
// that trailing one is suppressed. Earlier same-text failures stay in history.
export interface ErrorBlockLike {
  id: string;
  kind: string;
  error?: string | null;
  problem?: { kind?: string } | null;
}

const LIMIT_TEXT = /quota|rate.?limit|usage limit|limit reached|too many requests|\b429\b/i;

export const isLimitFailure = (block: ErrorBlockLike): boolean =>
  block.kind === "turn_end" &&
  !!block.error &&
  (LIMIT_TEXT.test(block.error) || /limit|quota|rate/i.test(block.problem?.kind ?? ""));

/** The trailing limit failure's block id, or null when a newer turn has started since. */
export function trailingLimitErrorId(blocks: readonly ErrorBlockLike[]): string | null {
  for (let i = blocks.length - 1; i >= 0; i--) {
    const block = blocks[i]!;
    if (block.kind === "user" || block.kind === "assistant") return null;
    if (isLimitFailure(block)) return block.id;
  }
  return null;
}

export interface LimitTargetLike {
  quota_limited?: boolean;
  waiting_until?: string | null;
}

/** The recovery time to show, when the thread is waiting for a limit reset. */
export function waitingUntil(target: LimitTargetLike | null | undefined, now = Date.now()): Date | null {
  if (!target?.waiting_until) return null;
  const until = new Date(target.waiting_until);
  return Number.isFinite(until.getTime()) && until.getTime() > now ? until : null;
}

export const limitPanelActive = (target: LimitTargetLike | null | undefined, now = Date.now()): boolean =>
  !!target?.quota_limited || waitingUntil(target, now) !== null;

/**
 * Local recovery time: "today at 15:00", "tomorrow at 15:00", a weekday
 * inside the week, then the date itself. A weekly limit can reset seven
 * days out, where the weekday alone reads as today.
 */
export function recoveryTimeLabel(until: Date, now = new Date()): string {
  const time = until.toLocaleTimeString(undefined, { hour: "numeric", minute: "2-digit" });
  const day = (date: Date) => Date.UTC(date.getFullYear(), date.getMonth(), date.getDate());
  const days = Math.round((day(until) - day(now)) / 86_400_000);
  if (days === 0) return `today at ${time}`;
  if (days === 1) return `tomorrow at ${time}`;
  if (days > 1 && days < 7) return `${until.toLocaleDateString(undefined, { weekday: "short" })} at ${time}`;
  const date = until.toLocaleDateString(undefined, {
    month: "short",
    day: "numeric",
    ...(until.getFullYear() === now.getFullYear() ? {} : { year: "numeric" as const }),
  });
  return `on ${date} at ${time}`;
}
