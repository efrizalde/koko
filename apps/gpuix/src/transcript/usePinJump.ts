// Jump to a pinned message (#282), transcript side: page older history in
// until the message is loaded (the find jump's paging), then reveal its row
// with context from measured rows above it. The pinned marker in the message
// footer confirms the landing; nothing else moves.
import { useEffect, useRef, type RefObject } from 'react'
import type { PublicInstance } from '@gpuix/react'
import { pageInTarget, type FindRowInfo } from '../find/jump.ts'
import type { usePaneAccess } from '../state.ts'
import { loadEarlier } from './store.ts'
import { finishPinJump, pinRowIndex, type PinJump } from './pinJump.ts'
import { toast } from '../shell/toasts.tsx'

export function usePinJumpLanding({ jump, pane, threadId, rows, lead, list, renderer, mountWindow, setAtTail, paneHeight }: {
  pane: ReturnType<typeof usePaneAccess>
  threadId: string | null
  rows: readonly (FindRowInfo & { key: string })[]
  lead: number
  list: RefObject<PublicInstance | null>
  renderer: { scrollToItem?: (id: number, index: number, offset?: number) => void }
  mountWindow: { reveal: (index: number) => void; height: (key: string, estimate: number) => number }
  setAtTail: (tail: boolean) => void
  paneHeight: number
  jump: PinJump | null
}) {
  const live = useRef({ rows, paneHeight })
  live.current = { rows, paneHeight }
  const landed = useRef(0)

  useEffect(() => {
    if (!jump || jump.threadId !== threadId || pane.frozen || landed.current === jump.generation) return
    let cancelled = false
    void pageInTarget(jump.pin, {
      blocks: () => pane.get().open.blocks,
      hasEarlier: () => pane.get().open.nextBeforeSeq != null,
      loadEarlier: () => loadEarlier(pane.id),
      cancelled: () => cancelled,
    }).then(() => {
      if (cancelled || !list.current) return
      const { rows: current, paneHeight: height } = live.current
      const index = pinRowIndex(current, jump.pin)
      if (index < 0) {
        // Paged to the start and still absent: the source is gone (deleted or
        // rewound away). Say so instead of leaving a dead click (#312).
        landed.current = jump.generation
        finishPinJump(pane.id, jump)
        toast('Source gone. That message is no longer in this thread.')
        return
      }
      landed.current = jump.generation
      setAtTail(false)
      mountWindow.reveal(index)
      // Include up to a third of a viewport of measured context. Guessing
      // the height of an unseen code fence can put the pin below the fold.
      let item = index, offset = -Math.round(height / 3)
      while (offset < 0 && item > 0) {
        const measured = mountWindow.height(current[item - 1]!.key, -1)
        if (measured < 0) break
        offset += measured
        item--
      }
      // Rows above not measured yet: keep the rest of the gap as a negative offset, so the pin never lands flush
      // with the top (under a Pal's floating header). The first row has nothing above it to show.
      renderer.scrollToItem?.(list.current.id, item + lead, item > 0 ? offset : Math.max(0, offset))
      finishPinJump(pane.id, jump)
    })
    return () => { cancelled = true }
  }, [jump?.generation, threadId])
}
