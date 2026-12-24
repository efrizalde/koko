// Jump to a pinned message (#282): the environment panel lives outside the
// transcript, so a jump is published per pane (the find session's pattern)
// and the transcript pages the message in and reveals its row.
import { useSyncExternalStore } from 'react'
import type { MessagePin } from '../../../../packages/koko-client/src/types.ts'
import type { TurnGroup } from '../../../../packages/koko-client/src/transcript.ts'
import { usePaneId } from '../state.ts'
import type { FindRowInfo } from '../find/jump.ts'

export interface PinJump {
  threadId: string
  pin: MessagePin
  generation: number
}

const jumps = new Map<string, PinJump>()
const listeners = new Set<() => void>()
let generation = 0

export function requestPinJump(paneId: string, threadId: string, pin: MessagePin) {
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
export function pinRowIndex(rows: readonly FindRowInfo[], pin: MessagePin): number {
  const turnAt = rows.findIndex((row) => row.main && turnHoldsPin(row.turn, pin.message_id))
  if (turnAt < 0) return -1
  if (pin.role === 'assistant') {
    for (let i = turnAt + 1; i < rows.length && rows[i]!.turn === rows[turnAt]!.turn; i++) {
      if (rows[i]!.answer) return i
    }
  }
  return turnAt
}
