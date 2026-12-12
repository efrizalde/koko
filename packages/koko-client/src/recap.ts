// The thread recap's shared view model: which state a recap surface shows,
// and its freshness label. Desktop and mobile read the same words from here.

import type { ThreadRecapState } from "./types.ts";

export type RecapView =
  | { kind: "loading" }
  | { kind: "unavailable" }
  | { kind: "empty"; generating: boolean; error: string | null }
  | { kind: "ready"; generating: boolean; error: string | null };

/** What a recap surface shows for a loaded state (`null` while the first read runs, `'failed'` when it failed). */
export function recapView(state: ThreadRecapState | null | "failed"): RecapView {
  if (state === null) return { kind: "loading" };
  if (state === "failed") return { kind: "unavailable" };
  const generating = state.generating === true;
  const error = state.error?.trim() ? state.error : null;
  return state.recap ? { kind: "ready", generating, error } : { kind: "empty", generating, error };
}

/** "Generated Oct 18 · 4:02 PM · through turn 14" — absolute in detail. */
export function recapMetaLabel(generatedAt: string, turnCount: number): string {
  const at = new Date(generatedAt);
  const when = Number.isNaN(at.getTime())
    ? ""
    : `${at.toLocaleDateString(undefined, { month: "short", day: "numeric" })} · ${at.toLocaleTimeString(undefined, { hour: "numeric", minute: "2-digit" })}`;
  const through = `through turn ${turnCount}`;
  return when ? `Generated ${when} · ${through}` : `Generated · ${through}`;
}

/** The stale chip's words: short on the chip, the detail beside it. */
export const STALE_LABEL = "Stale";
export const STALE_DETAIL = "Newer turns exist";

/** The quiet footnote under a recap: what it is, and what it is not. */
export const RECAP_FOOTNOTE = "A summary of the transcript, generated on this thread's machine. The conversation itself is unchanged.";
