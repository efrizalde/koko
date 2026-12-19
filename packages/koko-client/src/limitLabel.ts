// Plain words for a plan limit, shared by desktop and mobile so the same
// allowance reads the same everywhere. The distinguishing name comes first:
// the primary short and weekly allowances are "5h" and "Weekly", a
// model-specific weekly allowance is the model alone ("Opus"), and a
// plan-specific allowance names the plan before its window ("Max weekly").
// A name Koko does not recognise as one of those forms is a custom label
// (a quota source's own window, Cursor's meters) and is shown untouched,
// whatever window length rides along with it. Identity and sort keys are
// built from the window and the distinguishing name, never from the
// displayed label, so old and new label forms sort and key identically.

export interface LimitLike {
  name?: string | null;
  window_minutes?: number | null;
}

const SESSION_MINUTES = 300;
const WEEK_MINUTES = 10080;

const PRIMARY_SESSION = new Set([
  "five_hour", "five hour", "5-hour", "5 hour", "5h",
  "current session", "session", "primary",
]);
const PRIMARY_WEEKLY = new Set([
  "seven_day", "seven day", "7-day", "7 day", "weekly", "week",
  "this week", "current week", "current week (all models)", "secondary",
]);
// Model names a weekly allowance can be scoped to, in the forms providers
// report ("Opus this week", "weekly Opus"). A custom label that merely ends
// in a window word is not in this set and stays untouched.
const KNOWN_MODELS = new Set(["opus", "sonnet", "haiku", "fable"]);

function title(words: string): string {
  return words
    .split(/\s+/)
    .filter(Boolean)
    .map((word) => (word.toLowerCase() === "oauth" ? "OAuth" : word.charAt(0).toUpperCase() + word.slice(1)))
    .join(" ");
}

/** Snake/camel machine ids as spaced lower-case words; display names as-is. */
function machineWords(name: string): string[] | null {
  if (!/^[A-Za-z0-9]+(?:[_-][A-Za-z0-9]+)+$/.test(name) && !/^[a-z]+(?:[A-Z][a-z0-9]*)+$/.test(name)) return null;
  return name
    .replace(/([a-z0-9])([A-Z])/g, "$1 $2")
    .split(/[_-\s]+/)
    .map((word) => word.toLowerCase())
    .filter(Boolean);
}

type WindowKind = "session" | "weekly" | "monthly";

/** The window a machine id names, and the words left once it is removed. */
function splitWindow(words: string[]): { window: WindowKind; rest: string[] } | null {
  const joined = words.join(" ");
  const forms: [RegExp, WindowKind][] = [
    [/\bfive hour\b|\b5 hour\b|\bsession\b/, "session"],
    [/\bseven day\b|\b7 day\b|\bweekly\b|\bweek\b/, "weekly"],
    [/\bmonthly\b|\bmonth\b/, "monthly"],
  ];
  for (const [pattern, window] of forms) {
    const match = joined.match(pattern);
    if (!match || match.index === undefined) continue;
    const rest = `${joined.slice(0, match.index)} ${joined.slice(match.index + match[0].length)}`
      .split(/\s+/)
      .filter((word) => word && word !== "included" && word !== "only");
    return { window, rest };
  }
  return null;
}

const WINDOW_WORD: Record<WindowKind, string> = { session: "Session", weekly: "Weekly", monthly: "Monthly" };

/**
 * The models a limit covers, when one account has several limits per window:
 * "<models> · <window>" ("Claude and GPT models · 5-hour"), or a model-scoped
 * weekly name ("Opus this week").
 */
export function limitFamily(limit: LimitLike): string | null {
  const name = limit.name?.trim() ?? "";
  const cut = name.lastIndexOf(" · ");
  if (cut > 0) return name.slice(0, cut).trim() || null;
  const model = modelWeeklyName(name);
  return model;
}

/** "Opus" from "Opus this week" / "Sonnet only this week" / "Current week (Opus)"; null otherwise. */
function modelWeeklyName(name: string): string | null {
  const paren = name.match(/^current week \((.+)\)$/i);
  if (paren && !/^all models$/i.test(paren[1]!.trim())) return title(paren[1]!.trim());
  const suffix = name.match(/^(.+?)(?: only)? this week$/i);
  if (suffix) return title(suffix[1]!.trim());
  const words = name.toLowerCase().split(/\s+/);
  if (words.length === 2 && KNOWN_MODELS.has(words[0]!) && words[1] === "weekly") return title(words[0]!);
  if (words.length === 2 && words[0] === "weekly" && KNOWN_MODELS.has(words[1]!)) return title(words[1]!);
  return null;
}

function duration(minutes?: number | null): string | null {
  if (!minutes || minutes < 0 || !Number.isInteger(minutes)) return null;
  if (minutes === WEEK_MINUTES) return "Weekly";
  if (minutes > 1440 && minutes % 1440 === 0) return `${minutes / 1440}d`;
  const hours = Math.floor(minutes / 60);
  const rest = minutes % 60;
  if (!hours) return `${rest}m`;
  return rest ? `${hours}h ${rest}m` : `${hours}h`;
}

export function windowLabel(limit: LimitLike): string {
  const reported = duration(limit.window_minutes);
  if (reported) return reported;
  const name = limit.name?.trim() ?? "";
  const lower = name.toLowerCase();
  if (["primary", "secondary", "session", "current session"].includes(lower)) return name;
  if (PRIMARY_SESSION.has(lower)) return "5h";
  if (PRIMARY_WEEKLY.has(lower) || modelWeeklyName(name)) return "Weekly";
  const cut = name.lastIndexOf(" · ");
  if (cut > 0) return windowLabel({ name: name.slice(cut + 3) });
  const words = machineWords(name);
  if (words) {
    const split = splitWindow(words);
    if (split) return split.window === "session" && !words.includes("session") ? "5h" : WINDOW_WORD[split.window];
    return title(words.join(" "));
  }
  return name || "Usage limit";
}

/** The limit's plain label, distinguishing name first. */
export function limitLabel(limit: LimitLike): string {
  return formatLimit(limit, false);
}

// Saved choices use the original Session/Weekly names even when the UI shows hours.
function formatLimit(limit: LimitLike, identity: boolean): string {
  const name = limit.name?.trim() ?? "";
  const lower = name.toLowerCase();

  // "<models> · <window>": a weekly allowance is the models alone; a session
  // allowance keeps its window after the models, or the two would read alike.
  const cut = name.lastIndexOf(" · ");
  if (cut > 0) {
    const family = name.slice(0, cut).trim();
    const suffix = name.slice(cut + 3).trim();
    const suffixLower = suffix.toLowerCase();
    if (!identity) {
      if (!PRIMARY_WEEKLY.has(suffixLower) && !PRIMARY_SESSION.has(suffixLower)) return name;
      const window = windowLabel(limit);
      return window === "Weekly" ? family : `${family} · ${window}`;
    }
    if (PRIMARY_WEEKLY.has(suffixLower) || limit.window_minutes === WEEK_MINUTES) return family;
    if (PRIMARY_SESSION.has(suffixLower) || limit.window_minutes === SESSION_MINUTES) return `${family} · Session`;
    return name; // A custom suffix is part of the custom label.
  }

  const model = modelWeeklyName(name);
  if (model) return model;

  if (!identity && lower === "daily") return duration(limit.window_minutes) ?? name;
  if (!identity && (!name || PRIMARY_SESSION.has(lower) || PRIMARY_WEEKLY.has(lower))) return windowLabel(limit);
  if (!name) return limit.window_minutes === SESSION_MINUTES ? "Session" : windowLabel(limit);
  if (lower === "primary" || lower === "secondary") {
    // A bare "Primary"/"Secondary" only means Session/Weekly with its window.
    return limit.window_minutes === WEEK_MINUTES ? "Weekly" : "Session";
  }
  if (PRIMARY_SESSION.has(lower)) return "Session";
  if (PRIMARY_WEEKLY.has(lower)) return "Weekly";

  // Machine ids naming a plan or scope plus a window: the distinguishing
  // words first, the window in plain words after ("seven_day_overage_included"
  // is "Overage weekly", "pro_five_hour" is "Pro 5h"). A model-scoped
  // weekly id is the model alone ("seven_day_opus" is "Opus").
  const words = machineWords(name);
  if (words) {
    const split = splitWindow(words);
    if (split && split.rest.length > 0) {
      if (split.window === "weekly" && split.rest.length === 1 && KNOWN_MODELS.has(split.rest[0]!)) {
        return title(split.rest[0]!);
      }
      // "monthlyCredits" already reads distinguishing-first; keep its order.
      if (split.window === "monthly" && words[0] === "monthly") return title(words.join(" "));
      const window = identity ? WINDOW_WORD[split.window] : windowLabel(limit);
      return `${title(split.rest.join(" "))} ${window.toLowerCase()}`;
    }
    if (split) return identity ? WINDOW_WORD[split.window] : windowLabel(limit);
    return title(words.join(" "));
  }

  // Anything else is a custom label: untouched, even beside a known window.
  return name;
}

/** Effective window length for ordering; a model weekly row reports none. */
function effectiveMinutes(limit: LimitLike): number {
  if (limit.window_minutes != null && limit.window_minutes > 0) return limit.window_minutes;
  const name = limit.name?.trim().toLowerCase() ?? "";
  if (PRIMARY_SESSION.has(name)) return SESSION_MINUTES;
  if (PRIMARY_WEEKLY.has(name)) return WEEK_MINUTES;
  const label = windowLabel(limit);
  if (label === "5h" || label === "Session") return SESSION_MINUTES;
  if (label === "Weekly") return WEEK_MINUTES;
  return Number.MAX_SAFE_INTEGER;
}

/**
 * Identity for keying saved choices: window plus distinguishing name, so a
 * choice saved under an old label form ("Current session", "Opus this week")
 * still matches the same limit under its plain label.
 */
export function limitIdentityKey(limit: LimitLike): string {
  return `${effectiveMinutes(limit)}:${formatLimit(limit, true).toLowerCase()}`;
}

/**
 * Sort key with the same property: old and new label forms of one limit get
 * the same key, and windows order short before long as they always have.
 */
export function limitSortKey(limit: LimitLike): string {
  // The primary allowance of a window sorts before its model/plan/custom
  // allowances, as the daemon's window order has always placed them (a model
  // weekly row reports no length and lands after the primary week).
  const label = formatLimit(limit, true).toLowerCase();
  const primary = label === "session" || label === "weekly" ? 0 : 1;
  return `${String(effectiveMinutes(limit)).padStart(12, "0")}:${primary}:${label}`;
}

export function compareLimits(a: LimitLike, b: LimitLike): number {
  const minutes = effectiveMinutes(a) - effectiveMinutes(b);
  if (minutes !== 0) return minutes;
  return limitSortKey(a).localeCompare(limitSortKey(b));
}
