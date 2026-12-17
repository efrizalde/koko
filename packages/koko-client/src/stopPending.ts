/**
 * The pending state every composer stop path shares (#735): the first stop
 * request (button, Escape, menu, slash command) switches the control to a
 * disabled "Stopping…" immediately, and repeats send no second interrupt
 * while it is pending. It clears when the run ends, the request fails, the
 * connection drops, or the timeout below passes with the run still going, so
 * a missed run-end event never leaves the control stuck.
 */

/** How long a stop stays pending before the control offers Stop again. */
export const STOP_PENDING_TIMEOUT_MS = 15_000;

/** A stop request in flight for one thread, from when it was asked. */
export interface StopPending {
  threadId: string;
  requestedAt: number;
}

/** Whether `pending` still holds for this thread's running turn at `now`. */
export function stopPendingActive(
  pending: StopPending | null,
  threadId: string | null | undefined,
  running: boolean,
  now: number,
): boolean {
  return (
    !!pending &&
    !!threadId &&
    pending.threadId === threadId &&
    running &&
    now - pending.requestedAt < STOP_PENDING_TIMEOUT_MS
  );
}

/**
 * One stop request against the current pending state. `send` is true only
 * for the request that starts the pending state; a repeat for the same
 * running thread inside the timeout is ignored and sends nothing. A request
 * for another thread, or after the timeout, starts a fresh pending state.
 */
export function requestStopPending(
  pending: StopPending | null,
  threadId: string,
  running: boolean,
  now: number,
): { pending: StopPending | null; send: boolean } {
  if (!running) return { pending, send: false };
  if (stopPendingActive(pending, threadId, running, now))
    return { pending, send: false };
  return { pending: { threadId, requestedAt: now }, send: true };
}

/**
 * Drop the pending state: the request failed, the connection dropped (so a
 * reconnect starts clean), or the thread changed. A failure for another
 * thread leaves this thread's pending state alone.
 */
export function clearStopPending(
  pending: StopPending | null,
  threadId?: string | null,
): StopPending | null {
  if (threadId !== undefined && pending?.threadId !== threadId) return pending;
  return null;
}
