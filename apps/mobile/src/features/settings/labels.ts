// Words for the values Settings shows. Pure, so the pages never print a raw enum
// and the rules are testable.
import type {
  AccountStatus,
  DaemonUpdate,
  HarnessUpdate,
  LimitsStale,
  PermissionMode,
  ProviderUsage,
  Usage,
  UsageRow,
} from "../../state/protocol";
import { count } from "../../state/format.ts";

/** The composer's names for permission modes. */
export const PERMISSION_LABELS: Record<PermissionMode, string> = {
  supervised: "Ask before acting",
  "accept-edits": "Allow edits",
  auto: "Automatic",
  "full-access": "Full access",
};
export const permissionLabel = (mode: string) =>
  PERMISSION_LABELS[mode as PermissionMode] ?? "Ask before acting";

const DAEMON_UPDATE_LABELS: Record<DaemonUpdate["status"], string> = {
  not_checked: "Not checked",
  checking: "Checking…",
  current: "Up to date",
  available: "Update available",
  waiting: "Waiting to install",
  updating: "Updating…",
  restarting: "Restarting…",
  unsupported: "Not available",
  failed: "Update failed",
};
export const daemonUpdateLabel = (status: DaemonUpdate["status"]) =>
  DAEMON_UPDATE_LABELS[status] ?? "Not checked";

const HARNESS_UPDATE_LABELS: Record<HarnessUpdate["status"], string> = {
  not_checked: "Not checked",
  waiting: "Waiting",
  updating: "Updating…",
  updated: "Updated",
  current: "Up to date",
  unsupported: "Updates itself",
  failed: "Update failed",
};
export const harnessUpdateLabel = (status: HarnessUpdate["status"]) =>
  HARNESS_UPDATE_LABELS[status] ?? "Not checked";

const ACCOUNT_STATUS_LABELS: Record<AccountStatus, string> = {
  signed_in: "Signed in",
  needs_sign_in: "Needs sign-in",
  signed_out: "Signed out",
  unknown: "Status unknown",
};
export const accountStatusLabel = (status: AccountStatus) =>
  ACCOUNT_STATUS_LABELS[status] ?? "Status unknown";

/**
 * Paired-device access for this connection, from the one shared derivation:
 * `read` lists devices, `writes` changes them. The status line, the Tailscale
 * switch and the device rows all gate on the same `writes` value.
 */
export { deviceAccess } from "../../../../../packages/koko-client/src/deviceAccess.ts";
export type { DeviceAccess } from "../../../../../packages/koko-client/src/deviceAccess.ts";

export type Route = "This computer" | "Tailscale" | "Local network" | "Internet";

/** How the phone reaches the computer, from the address it uses. */
export function connectionRoute(url: string): Route {
  let host = "";
  try {
    host = new URL(url.replace(/^ws/, "http")).hostname.toLowerCase();
  } catch {
    return "Internet";
  }
  host = host.replace(/^\[|\]$/g, "");
  if (host === "localhost" || host === "::1") return "This computer";
  if (host.endsWith(".ts.net")) return "Tailscale";
  // Tailscale IPv6 addresses live in fd7a:115c:a1e0::/48, inside the
  // unique local range below, so they read as Tailscale before it.
  if (host.startsWith("fd7a:115c:a1e0:")) return "Tailscale";
  const parts = host.split(".").map(Number);
  if (parts.length === 4 && parts.every((n) => Number.isInteger(n) && n >= 0 && n <= 255)) {
    const [a, b] = parts as [number, number, number, number];
    if (a === 127) return "This computer";
    if (a === 100 && b >= 64 && b <= 127) return "Tailscale";
    if (a === 10 || (a === 192 && b === 168) || (a === 172 && b >= 16 && b <= 31) || (a === 169 && b === 254))
      return "Local network";
  }
  // Unique local (fc00::/7) and link local (fe80::/10) are address ranges, so
  // they only count on an IP literal, never on a public name starting alike.
  if (host.endsWith(".local") || (host.includes(":") && (/^f[cd]/.test(host) || /^fe[89ab]/.test(host))))
    return "Local network";
  return "Internet";
}

/** "192.168.1.4:4199" from "ws://192.168.1.4:4199/ws". */
const CONNECTION_LABELS: Record<string, string> = {
  open: "Connected",
  connecting: "Connecting…",
  reconnecting: "Reconnecting…",
  failed: "Can't connect",
  closed: "Disconnected",
  idle: "Disconnected",
};
/** The active computer's connection, in words ("Connected", "Reconnecting…"). */
export const connectionLabel = (status: string) => CONNECTION_LABELS[status] ?? "Disconnected";

export const shortAddress = (url: string) =>
  url.replace(/^(wss?|https?):\/\//, "").replace(/\/ws$/, "").replace(/\/$/, "");

// ---- plan limits ----

type Limit = NonNullable<ProviderUsage["limits"]>[number];

// Plain limit labels are shared with desktop: 5h/Weekly for the primary
// allowances, the model alone for a model weekly allowance, plan first for
// plan-specific ones, custom labels untouched.
export { compareLimits, limitFamily, limitIdentityKey, limitLabel, limitSortKey, windowLabel } from "../../../../../packages/koko-client/src/limitLabel.ts";

/** 0–100, or null when the agent reported nonsense. */
export function usedPercent(limit: Limit): number | null {
  return Number.isFinite(limit.used_percent) ? Math.min(100, Math.max(0, limit.used_percent)) : null;
}

/** Colour only near a limit: 25 % left warns, 10 % left is critical. */
export function limitTone(percent: number | null): "accent" | "warning" | "negative" {
  if (percent === null || percent < 75) return "accent";
  return percent >= 90 ? "negative" : "warning";
}

// The fill-direction rules are shared with desktop; mobile starts from
// used-fill, the direction its rings have always drawn. The tone above always
// reads the used share, whichever way a ring fills.
export {
  limitDualLabel,
  limitFillPercent,
  limitPaceTickPercent,
  limitScreenReaderText,
  normalizeLimitFillMode,
  type LimitFillMode,
} from "../../../../../packages/koko-client/src/limitFill.ts";

/** "Resets in 2h 10m", "Resets in 3d 4h"; the agent's own words when Koko could not read them as a time; null without either. */
export function resetsLabel(resetsAt: number | null, now: number, text?: string | null): string | null {
  // An unreadable reset time is no reset time: fall back to the agent's own
  // words, never "Resets in NaNd NaNh".
  if (resetsAt == null || !Number.isFinite(resetsAt)) return text?.trim() ? `Resets ${text.trim()}` : null;
  const minutes = Math.round((resetsAt * 1000 - now) / 60_000);
  if (minutes <= 0) return "Resets soon";
  if (minutes < 60) return `Resets in ${minutes}m`;
  if (minutes < 1440) return `Resets in ${Math.floor(minutes / 60)}h ${minutes % 60}m`;
  return `Resets in ${Math.floor(minutes / 1440)}d ${Math.floor((minutes % 1440) / 60)}h`;
}

/** Why the numbers may be old, in plain words; null when they are live. */
export function staleLabel(stale: LimitsStale | undefined, signIn?: { agent: string; computer?: string | null }): string | null {
  switch (stale) {
    case "login_refresh":
      return "Sign in again on your computer to update these.";
    case "throttled":
      return "Updated less often for now.";
    case "unavailable":
      return "Couldn't read the latest numbers.";
    case "signed_out":
      // The phone never signs an agent in remotely: it says where to do it.
      return `Sign in to ${signIn?.agent ?? "the agent"} on ${signIn?.computer || "your computer"} to update limits.`;
    case "from_last_run":
      return "From the last run.";
    case "network_edge":
      return "Temporarily blocked by the network. Your login is fine.";
    default:
      return null;
  }
}

/** Choices 1…max for a limit picker. */
export const rangeChoices = (min: number, max: number) =>
  Array.from({ length: max - min + 1 }, (_, i) => min + i);

/**
 * Tokens a row processed, on the desktop basis: fresh input, cache reads and
 * writes, and output. Subagent and other side work is already inside those
 * totals (the `other_` fields are subsets), so it counts once, never twice.
 */
export function processedTokens(usage: Usage): number {
  return usage.input_tokens + usage.cache_read_tokens + usage.cache_write_tokens + usage.output_tokens;
}

/** "1,200 processed tokens · 900 cache read", cache read apart when there is any. */
export function usageTokenLabel(row: UsageRow): string {
  const cacheRead = row.usage.cache_read_tokens;
  return [count(processedTokens(row.usage), "processed token"), cacheRead ? count(cacheRead, "cache read", "cache read") : null]
    .filter(Boolean)
    .join(" · ");
}

/** The Cost section footer: an API estimate, not the bill, with partial pricing kept plain. */
export function usageCostFooter(total: UsageRow): string {
  const basis = "Processed tokens include cache and subagent work.";
  if (total.unpriced && total.cost_usd === 0 && !total.cost_estimated)
    return `No price known yet. Tap a model to set one. Priced totals are an API estimate, not your bill. ${basis}`;
  if (total.unpriced)
    return `Known amount only, some models have no price yet. Tap a model to set one. API estimate, not your bill. ${basis}`;
  if (total.cost_estimated)
    return `API estimate at list or your model prices, not your bill. ${basis}`;
  return `API estimate from reported tokens, not your bill. ${basis}`;
}
