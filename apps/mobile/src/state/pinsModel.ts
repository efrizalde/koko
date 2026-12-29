// Pinned-message jump model (#282), kept free of runtime imports so it is
// unit-testable: where a pin's row is, and the pending jump the pinned list
// publishes for the thread screen. A saved excerpt jumps the same way, by
// the seq its From link names (#312).
import type { MessagePin } from "./protocol";
import type { TurnRow } from "./turnRows";

/** A jump target: a pin (message id known), or a saved excerpt's message seq. */
export type JumpTarget = Pick<MessagePin, "seq"> & Partial<MessagePin>;

export interface PinJumpRequest {
  threadId: string;
  pin: JumpTarget;
  generation: number;
}

let pending: PinJumpRequest | null = null;
let generation = 0;
const listeners = new Set<() => void>();

export function requestPinJump(threadId: string, pin: JumpTarget) {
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

/**
 * The message seq a thread link names, or undefined. Only a positive
 * integer `seq` in the query counts, so a link still cannot carry a send,
 * permission, branch, or worktree change.
 */
export function threadLinkSeq(href: string): number | undefined {
  const hash = href.indexOf("#");
  const at = href.indexOf("?");
  // A "?" after the "#" is fragment text, not a query, so it names no seq.
  if (at < 0 || (hash >= 0 && at > hash)) return undefined;
  const raw = new URLSearchParams(href.slice(at + 1, hash >= 0 ? hash : undefined)).get("seq");
  // Plain decimal only: "1e3", "0x10", "+7" and "7.0" are not the integer
  // a saved excerpt link writes, however Number would read them.
  if (!raw || !/^[0-9]+$/.test(raw)) return undefined;
  const seq = Number(raw);
  return Number.isSafeInteger(seq) && seq > 0 ? seq : undefined;
}

/** The row holding the target message, or -1 while it is still in unloaded history or folded work. */
export function pinRowIndex(rows: readonly TurnRow[], pin: JumpTarget): number {
  return rows.findIndex((row) => {
    if (row.kind !== "block") return false;
    const block = row.block;
    if (pin.message_id) {
      if (block.kind === "user") return block.id === pin.message_id;
      if (block.kind === "assistant") return block.messageId === pin.message_id;
      return false;
    }
    return (block.kind === "user" || block.kind === "assistant") && block.seq === pin.seq;
  });
}

/** Whether the pinned message sits in this turn's folded work (expand before scrolling). */
export function pinNeedsExpand(rows: readonly TurnRow[], pin: JumpTarget): boolean {
  return !!pin.turn_id && pinRowIndex(rows, pin) < 0 && rows.some((row) => row.kind === "work" && (row.turnId === pin.turn_id || row.turnId.startsWith(`${pin.turn_id}@`)) && !row.expanded);
}

/** The turn holding a seq-only target in the loaded blocks, so its folded work can unfold. */
export function jumpTurnId(
  blocks: readonly { kind: string; seq: number; turnId: string }[],
  pin: JumpTarget,
): string | undefined {
  if (pin.message_id) return pin.turn_id;
  return blocks.find((block) => (block.kind === "user" || block.kind === "assistant") && block.seq === pin.seq)?.turnId;
}

/**
 * Where to land when the target block is loaded but its own row is hidden,
 * as intermediate narration is in the minimal density: its turn's work row,
 * else the turn's prompt. -1 when the block is not loaded at all.
 */
export function jumpFallbackRowIndex(
  rows: readonly TurnRow[],
  blocks: readonly { kind: string; seq: number; turnId: string }[],
  pin: JumpTarget,
): number {
  const turnId = jumpTurnId(blocks, pin);
  if (!turnId) return -1;
  const work = rows.findIndex((row) => row.kind === "work" && (row.turnId === turnId || row.turnId.startsWith(`${turnId}@`)));
  if (work >= 0) return work;
  return rows.findIndex((row) => row.kind === "block" && row.block.kind === "user" && row.block.turnId === turnId);
}
