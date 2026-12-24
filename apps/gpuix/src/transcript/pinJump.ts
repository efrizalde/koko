// Jump to a pinned message (#282): the environment panel lives outside the
// transcript, so a jump is published per pane (the find session's pattern)
// and the transcript pages the message in and reveals its row.
import { useSyncExternalStore } from 'react'
import type { MessagePin } from '../../../../packages/koko-client/src/types.ts'
import type { TurnGroup } from '../../../../packages/koko-client/src/transcript.ts'
import { usePaneId } from '../state.ts'
import { turnHolds, type FindRowInfo } from '../find/jump.ts'

/** A jump target: a pin (message id known), or a saved excerpt's message seq (#312). */
export type JumpTarget = Pick<MessagePin, 'seq'> & Partial<Pick<MessagePin, 'message_id' | 'role'>>

export interface PinJump {
  threadId: string
  pin: JumpTarget
  generation: number
}

const jumps = new Map<string, PinJump>()
const listeners = new Set<() => void>()
let generation = 0

export function requestPinJump(paneId: string, threadId: string, pin: JumpTarget) {
  jumps.set(paneId, { threadId, pin, generation: ++generation })
  for (const listener of listeners) listener()
}

// A Settings round trip remounts the pane. A completed jump must not
// override its saved scroll position, or clear a newer request.
export function finishPinJump(paneId: string, jump: PinJump) {
  if (jumps.get(paneId) !== jump) return
  jumps.delete(paneId)
  for (const listener of listeners) listener()
}

export function usePinJump(paneId?: string): PinJump | null {
  const fallback = usePaneId()
  const id = paneId ?? fallback
  return useSyncExternalStore(
    (listener) => { listeners.add(listener); return () => { listeners.delete(listener) } },
    () => jumps.get(id) ?? null,
  )
}

/** Whether a turn holds the pinned message: its prompt, its final answer, or a mid-turn message in its work. */
export function turnHoldsPin(turn: TurnGroup, messageId: string): boolean {
  return turn.user?.id === messageId
    || turn.answer?.messageId === messageId
    || turn.work.some((block) => block.kind === 'user' && block.id === messageId)
}

/**
 * The row to reveal for a pin: for an answer, its first rendered piece (the
 * main row is the prompt and work above it); otherwise the turn's main row.
 */
export function pinRowIndex(rows: readonly FindRowInfo[], pin: JumpTarget): number {
  const turnAt = rows.findIndex((row) => row.main && (pin.message_id ? turnHoldsPin(row.turn, pin.message_id) : turnHolds(row.turn, pin.seq)))
  if (turnAt < 0) return -1
  if (pin.role === 'assistant' || (!pin.message_id && rows[turnAt]!.turn.answer?.seq === pin.seq)) {
    for (let i = turnAt + 1; i < rows.length && rows[i]!.turn === rows[turnAt]!.turn; i++) {
      if (rows[i]!.answer) return i
    }
  }
  return turnAt
}
