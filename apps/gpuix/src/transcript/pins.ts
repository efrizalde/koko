// What every pin list needs (the environment panel's and a Pal's Work tab): the open thread's pins, which of them were
// rewound away, and unpinning one.
import { useMemo, useState } from 'react'
import { messagePinReverted } from '../../../../packages/koko-client/src/messagePins.ts'
import { rewoundTurnIds, type Block } from '../../../../packages/koko-client/src/transcript.ts'
import type { MessagePin } from '../../../../packages/koko-client/src/types.ts'
import { toastProblem } from '../problems/toast.ts'
import { requireThreadClient, useApp } from '../state.ts'

const NO_PINS: readonly MessagePin[] = []

/** The open thread's pins in transcript order, and whether a pin's message was rewound away. */
export function useThreadPins(): { pins: readonly MessagePin[]; reverted: (pin: MessagePin) => boolean } {
  const pins = useApp((s) => s.open.pins ?? NO_PINS)
  const selectRewound = useMemo(() => {
    let seenBlocks: readonly Block[] | undefined
    let seenKey = ''
    let seenSet = new Set<string>()
    return (s: { open: { pins?: MessagePin[]; blocks: Block[] } }) => {
      if (!(s.open.pins?.length)) return seenSet
      const blocks = s.open.blocks
      if (blocks === seenBlocks) return seenSet
      seenBlocks = blocks
      const next = rewoundTurnIds(blocks)
      const key = next.size === 0 ? '' : [...next].join('\0')
      if (key === seenKey) return seenSet
      seenKey = key
      seenSet = next
      return next
    }
  }, [])
  const rewound = useApp(selectRewound)
  return { pins, reverted: (pin) => messagePinReverted(pin, rewound) }
}

/** Unpins one message. The daemon's event removes the row, so `busy` only clears when the call fails. */
export function useUnpin(threadId: string, messageId: string): { busy: boolean; unpin: () => Promise<void> } {
  const machineId = useApp((s) => s.selectedMachineId)
  const [busy, setBusy] = useState(false)
  const unpin = async () => {
    if (busy) return
    setBusy(true)
    try {
      await requireThreadClient(threadId, machineId).call('threads.pins.set', { thread_id: threadId, message_id: messageId, pinned: false })
    } catch (e) {
      toastProblem(e, { action: 'unpin this message' })
      setBusy(false)
    }
  }
  return { busy, unpin }
}
