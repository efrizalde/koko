// The phone bottom bar's customizable sections: the reader's order and the
// ones they hid, kept on this phone. Pure rules only; `bottomBar.ts` owns
// storage and the live store. A saved order from an older version gains
// sections added since at the end, sections that no longer exist drop out,
// and a section never appears twice, so preferences survive app updates.

export const BOTTOM_BAR_SECTION_IDS = [
  "pals",
  "tasks",
  "notes",
  "projects",
  "pulls",
  "schedules",
  "activity",
  "usage",
  "sessions",
] as const;

export type BottomBarSectionId = (typeof BOTTOM_BAR_SECTION_IDS)[number];

export type BottomBarPrefs = {
  /** Every customizable section, in the reader's order. */
  order: BottomBarSectionId[];
  /** Sections the reader hid; they keep their place in `order`. */
  hidden: BottomBarSectionId[];
};

export const DEFAULT_BOTTOM_BAR_PREFS: BottomBarPrefs = {
  order: [...BOTTOM_BAR_SECTION_IDS],
  hidden: [],
};

/** Customizable slots beside the fixed Home and Search entries. */
export const BOTTOM_BAR_CAPACITY = 2;

/**
 * Bring a saved value (any shape an older version may have written) up to
 * the sections this version knows: known ids keep their saved order, first
 * occurrence wins, unknown ids drop, and sections the saved value predates
 * append at the end, shown.
 */
export function reconcileBottomBarPrefs(
  raw: unknown,
  known: readonly string[] = BOTTOM_BAR_SECTION_IDS,
): BottomBarPrefs {
  const value = (raw && typeof raw === "object" ? raw : {}) as {
    order?: unknown;
    hidden?: unknown;
  };
  const savedOrder = Array.isArray(raw) ? raw : Array.isArray(value.order) ? value.order : [];
  const savedHidden = Array.isArray(value.hidden) ? value.hidden : [];
  const order: string[] = [];
  for (const id of savedOrder)
    if (typeof id === "string" && known.includes(id) && !order.includes(id)) order.push(id);
  for (const id of known) if (!order.includes(id)) order.push(id);
  const hidden: string[] = [];
  for (const id of savedHidden)
    if (typeof id === "string" && known.includes(id) && !hidden.includes(id)) hidden.push(id);
  return {
    order: order as BottomBarSectionId[],
    hidden: hidden as BottomBarSectionId[],
  };
}

export function parseBottomBarPrefs(raw: string | null): BottomBarPrefs {
  if (!raw) return { order: [...DEFAULT_BOTTOM_BAR_PREFS.order], hidden: [] };
  try {
    return reconcileBottomBarPrefs(JSON.parse(raw));
  } catch {
    return { order: [...DEFAULT_BOTTOM_BAR_PREFS.order], hidden: [] };
  }
}

export function serializeBottomBarPrefs(prefs: BottomBarPrefs): string {
  return JSON.stringify({ v: 1, order: prefs.order, hidden: prefs.hidden });
}

/** Move one section a step earlier (-1) or later (+1); at an end it stays. */
export function moveBottomBarSection(
  prefs: BottomBarPrefs,
  id: BottomBarSectionId,
  delta: -1 | 1,
): BottomBarPrefs {
  const order = [...prefs.order];
  const from = order.indexOf(id);
  const to = from + delta;
  if (from < 0 || to < 0 || to >= order.length) return prefs;
  order.splice(from, 1);
  order.splice(to, 0, id);
  return { ...prefs, order };
}

export function setBottomBarSectionHidden(
  prefs: BottomBarPrefs,
  id: BottomBarSectionId,
  hidden: boolean,
): BottomBarPrefs {
  const next = hidden
    ? prefs.hidden.includes(id)
      ? prefs.hidden
      : [...prefs.hidden, id]
    : prefs.hidden.filter((other) => other !== id);
  return next === prefs.hidden ? prefs : { ...prefs, hidden: next };
}

/**
 * Which enabled sections sit in the bar and which wait in the overflow
 * ("More") entry, which is always present beside them. The section the
 * reader is currently
 * in always stays reachable: a hidden current section joins the overflow
 * rather than leaving the reader on a screen the bar disowns. Hiding every
 * section still leaves the fixed entries (and Settings in the overflow).
 */
export function bottomBarLayout(
  prefs: BottomBarPrefs,
  current?: string | null,
  capacity: number = BOTTOM_BAR_CAPACITY,
): { bar: BottomBarSectionId[]; overflow: BottomBarSectionId[] } {
  const enabled = prefs.order.filter((id) => !prefs.hidden.includes(id));
  const bar = enabled.slice(0, Math.max(0, capacity));
  const overflow = enabled.slice(bar.length);
  if (
    current &&
    (BOTTOM_BAR_SECTION_IDS as readonly string[]).includes(current) &&
    !bar.includes(current as BottomBarSectionId) &&
    !overflow.includes(current as BottomBarSectionId)
  )
    overflow.push(current as BottomBarSectionId);
  return { bar, overflow };
}
