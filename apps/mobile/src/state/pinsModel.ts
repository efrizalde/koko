// Pinned-message jump model (#282), kept free of runtime imports so it is
// unit-testable: where a pin's row is, and the pending jump the pinned list
// publishes for the thread screen.
import type { MessagePin } from "./protocol";
import type { TurnRow } from "./turnRows";

export interface PinJumpRequest {
  threadId: string;
  pin: MessagePin;
  generation: number;
}

let pending: PinJumpRequest | null = null;
let generation = 0;
const listeners = new Set<() => void>();

export function requestPinJump(threadId: string, pin: MessagePin) {
  pending = { threadId, pin, generation: ++generation };
  for (const listener of listeners) listener();
}

export function subscribePinJump(listener: () => void): () => void {
  listeners.add(listener);
  return () => listeners.delete(listener);
}

export function pendingPinJump(): PinJumpRequest | null {
  return pending;
}

export function clearPinJump(generationDone: number) {
  if (pending?.generation === generationDone) pending = null;
}

/** The row holding the pinned message, or -1 while it is still in unloaded history or folded work. */
export function pinRowIndex(rows: readonly TurnRow[], pin: MessagePin): number {
  return rows.findIndex((row) => {
    if (row.kind !== "block") return false;
    const block = row.block;
    if (block.kind === "user") return block.id === pin.message_id;
    if (block.kind === "assistant") return block.messageId === pin.message_id;
    return false;
  });
}

/** Whether the pinned message sits in this turn's folded work (expand before scrolling). */
export function pinNeedsExpand(rows: readonly TurnRow[], pin: MessagePin): boolean {
  return pinRowIndex(rows, pin) < 0 && rows.some((row) => row.kind === "work" && (row.turnId === pin.turn_id || row.turnId.startsWith(`${pin.turn_id}@`)) && !row.expanded);
}
