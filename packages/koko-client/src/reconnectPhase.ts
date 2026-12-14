// How a dropped machine reads while it is coming back (issue #434).
//
// Phones suspend the app in the background and sockets die with it, so returning
// from the camera or another app nearly always lands on a dropped connection
// that reconnects within a second or two. Flipping straight to offline flashes
// an alarm for a machine that was never really away, so a drop reads in phases:
//
// - `live`: answering now.
// - `settling`: dropped within the grace (about 4 s). Nothing is shown; the
//   last lists stay as they were.
// - `reconnecting`: still down after the grace, inside the reconnect window
//   (about 15 s from the drop). One quiet "Reconnecting…" line; the last lists
//   stay, and actions already know the machine cannot be reached.
// - `offline`: the window ran out. The offline problem shows, lists read as
//   the cached copies they are.
// - `final`: it cannot return on its own (revoked, paused, unpaired). The
//   problem shows at once, with no grace.
//
// Returning to the foreground restarts the grace for a machine that is not
// live: the drop the user sees is the one from the resume, not however long
// the app sat suspended. A final state never restarts.
//
// This module is pure: callers pass the clock reading in, so tests drive it
// with a fake clock and no timers.

/** How long a drop stays invisible while the socket settles (about 4 s). */
export const RECONNECT_SETTLING_MS = 4_000;
/** How long from the drop before a machine reads offline (about 15 s). */
export const RECONNECT_WINDOW_MS = 15_000;

export type ReconnectPhase = "live" | "settling" | "reconnecting" | "offline" | "final";

export interface ReconnectInput {
  /** The socket is open and answering. */
  live: boolean;
  /** It cannot return on its own: revoked, paused or unpaired. No grace. */
  final?: boolean;
  /** When the current drop began (clock ms); undefined when it never dropped or the drop is over. */
  droppedAt?: number;
  /** The clock reading to judge against (clock ms). */
  now: number;
  settlingMs?: number;
  windowMs?: number;
}

/** The phase a machine reads in at `now`. */
export function reconnectPhase(input: ReconnectInput): ReconnectPhase {
  if (input.final) return "final";
  if (input.live) return "live";
  if (input.droppedAt === undefined) return "offline";
  const downFor = input.now - input.droppedAt;
  if (downFor < (input.settlingMs ?? RECONNECT_SETTLING_MS)) return "settling";
  if (downFor < (input.windowMs ?? RECONNECT_WINDOW_MS)) return "reconnecting";
  return "offline";
}

/**
 * The drop time after a foreground resume: a machine that is not live starts
 * its grace over from the resume, so the suspended stretch does not count
 * against it. Live and final machines keep their drop time (a final state
 * shows at once however often the app resumes).
 */
export function resumedDrop(input: { live: boolean; final?: boolean; droppedAt?: number; now: number }): number | undefined {
  if (input.live || input.final) return input.droppedAt;
  return input.now;
}

/**
 * When the phase next changes on its own (clock ms), or undefined when only an
 * event (the socket opening, a final state, a resume) can change it. Callers
 * arm one timer for this instead of polling.
 */
export function nextPhaseChange(input: ReconnectInput): number | undefined {
  const phase = reconnectPhase(input);
  if (phase === "settling") return input.droppedAt! + (input.settlingMs ?? RECONNECT_SETTLING_MS);
  if (phase === "reconnecting") return input.droppedAt! + (input.windowMs ?? RECONNECT_WINDOW_MS);
  return undefined;
}

/** Whether the last lists stay as they were (not greyed as cached copies) in this phase. */
export function listsStayLive(phase: ReconnectPhase): boolean {
  return phase === "live" || phase === "settling" || phase === "reconnecting";
}
