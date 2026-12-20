// How a return to the foreground reads (#434). Not every `active` event is a
// return: a system overlay or alert only makes the app inactive, and the first
// activation after launch is just the launch. Neither backgrounded the app, so
// neither does reconnect work. A real return is classified by how long the app
// was actually in the background: a short absence probes the connections that
// are still there, a long one rechecks everything (grace restart, dropped
// machines retried, routes looked at again).
//
// The background stamp is taken when the background event arrives, and the
// classification happens in the same handler that sees `active`, before any
// queued reconnect work runs. A long suspension can therefore never be
// misread as a brief switch just because the code that would measure it only
// got to run after the resume.
//
// This module is pure: callers pass the clock reading in, so tests drive it
// with a fake clock and no timers.
import { RECONNECT_WINDOW_MS } from "../../../../packages/koko-client/src/reconnectPhase";

/**
 * Backgrounded at least this long counts as a long absence. It matches the
 * reconnect window: past it a dropped machine already reads offline, so the
 * return owes it the full recheck and a fresh grace. Shorter than that the
 * drop is still inside its grace and a probe of the live sockets is enough.
 */
export const LONG_BACKGROUND_MS = RECONNECT_WINDOW_MS;

/** What a foreground event asks for: nothing, a probe of live sockets, or the full recheck. */
export type ForegroundReturn = "none" | "probe" | "full";

export interface ForegroundResumeTracker {
  /** Note one app-state event (`active`, `background`, `inactive`) at `now`; returns what it asks for. */
  note(state: string, now: number): ForegroundReturn;
}

export function createForegroundResumeTracker(): ForegroundResumeTracker {
  let backgroundedAt: number | undefined;
  return {
    note(state, now) {
      if (state === "background") {
        // Stamp the first entry only: a repeated background event must not
        // move the start and shrink a long absence into a short one.
        backgroundedAt ??= now;
        return "none";
      }
      if (state !== "active") return "none"; // inactive: an overlay, an alert, the way back in. Not a return.
      if (backgroundedAt === undefined) return "none"; // first activation, or never backgrounded
      const awayFor = now - backgroundedAt;
      backgroundedAt = undefined;
      return awayFor >= LONG_BACKGROUND_MS ? "full" : "probe";
    },
  };
}
