// Pinned messages: shared fold and ordering for desktop and mobile. The
// daemon owns the list (table + `message_pin_updated` events); clients seed
// from `threads.get` and fold events, so every window converges.

import type { MessageId, MessagePin, ThreadEvent, TurnId } from "./types.ts";

/** Transcript order: by message position, then pin time for stability. */
export function sortMessagePins(pins: readonly MessagePin[]): MessagePin[] {
  return [...pins].sort((a, b) => a.seq - b.seq || a.pinned_at.localeCompare(b.pinned_at));
}

/** Fold one pin event. Returns the same array when nothing changed. */
export function applyMessagePinEvent(
  pins: readonly MessagePin[],
  event: Extract<ThreadEvent, { kind: "message_pin_updated" }>,
): MessagePin[] {
  if (!event.pinned) {
    return pins.some((pin) => pin.message_id === event.message_id)
      ? pins.filter((pin) => pin.message_id !== event.message_id)
      : (pins as MessagePin[]);
  }
  if (!event.pin) return pins as MessagePin[];
  const existing = pins.find((pin) => pin.message_id === event.message_id);
  if (existing && JSON.stringify(existing) === JSON.stringify(event.pin)) return pins as MessagePin[];
  return sortMessagePins([...pins.filter((pin) => pin.message_id !== event.message_id), event.pin]);
}

export function isMessagePinned(pins: readonly MessagePin[], messageId: MessageId | null | undefined): boolean {
  return !!messageId && pins.some((pin) => pin.message_id === messageId);
}

/**
 * Whether a pin's message was rewound away. The daemon marks it at list
 * time (it can see unloaded history); a revert that lands while the thread
 * is open is caught here from the loaded blocks' rewound turns.
 */
export function messagePinReverted(pin: MessagePin, rewoundTurns: ReadonlySet<TurnId>): boolean {
  return !!pin.reverted || rewoundTurns.has(pin.turn_id);
}
