// Send-hold model (#649), kept free of runtime imports so it is
// unit-testable: while a sent bubble settles, the transcript must not chase
// the end with the row's estimated height. The list holds still until the
// outgoing row has been measured and, on Android when the keyboard was up,
// until it has finished closing; then one animated scroll settles it. A
// hold whose events never arrive gives the list back after the cap, so a
// missed size or keyboard event cannot strand the reader away from the end.

/** Longest a send may hold the list before it is given back. */
export const SEND_HOLD_CAP_MS = 900;

export interface SendHold {
  /** Row key of the outgoing bubble being measured. */
  key: string;
  startedAt: number;
  /** The outgoing row reported its real height. */
  sized: boolean;
  /** Android only: the keyboard was up at send and has not finished closing. */
  keyboardPending: boolean;
}

export type SendHoldEvent =
  | { type: "sized"; key: string }
  | { type: "keyboard-hidden" }
  | { type: "tick"; now: number }
  | { type: "cancelled" };

export interface SendHoldStep {
  /** The hold still in force, or null once it releases. */
  hold: SendHold | null;
  /** Release should settle with one animated scroll to the end. */
  settleScroll: boolean;
}

export function createSendHold(input: {
  key: string;
  now: number;
  platform: string;
  keyboardUp: boolean;
}): SendHold {
  return {
    key: input.key,
    startedAt: input.now,
    sized: false,
    // iOS settles on measurement alone; only Android waits out the keyboard,
    // whose closing resize is what uncovered (or covered) the bubble there.
    keyboardPending: input.platform === "android" && input.keyboardUp,
  };
}

/** Advance a hold by one event; a released hold settles exactly once. */
export function advanceSendHold(
  hold: SendHold | null,
  event: SendHoldEvent,
): SendHoldStep {
  if (!hold) return { hold: null, settleScroll: false };
  if (event.type === "cancelled")
    return { hold: null, settleScroll: false };
  const next = { ...hold };
  if (event.type === "sized") {
    // Another row measuring says nothing about the outgoing bubble.
    if (event.key !== hold.key) return { hold, settleScroll: false };
    next.sized = true;
  } else if (event.type === "keyboard-hidden") {
    next.keyboardPending = false;
  } else if (event.now - hold.startedAt >= SEND_HOLD_CAP_MS) {
    return { hold: null, settleScroll: true };
  }
  if (next.sized && !next.keyboardPending)
    return { hold: null, settleScroll: true };
  return { hold: next, settleScroll: false };
}

/**
 * Instant re-pin on new rows or turn end is iOS-only, where it rescues a
 * stranded native anchor. Android relies on maintain-at-end, which waits
 * for measured rows instead of teleporting by the estimate.
 */
export function shouldInstantRepin(platform: string): boolean {
  return platform === "ios";
}

/** Maintain-at-end stays off while a send settles, whatever following says. */
export function maintainAtEnd(following: boolean, hold: SendHold | null): boolean {
  return following && !hold;
}

/**
 * The working-indicator slot joins in the same render as the outgoing
 * bubble (or the first render that sees a turn running) and then stays for
 * as long as the thread is open, so the indicator fading in and out inside
 * it never changes the content height. The caller resets `joined` when the
 * thread changes.
 */
export function workingSlotShown(input: {
  joined: boolean;
  outgoing: boolean;
  running: boolean;
}): boolean {
  return input.joined || input.outgoing || input.running;
}
