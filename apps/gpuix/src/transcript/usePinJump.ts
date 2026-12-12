// Jump to a pinned message (#282), transcript side: page older history in
// until the message is loaded (the find jump's paging), then reveal its row
// a third of the way down the viewport. The pinned marker in the message
// footer confirms the landing; nothing else moves.
import { useEffect, useRef, type RefObject } from 'react'
import type { PublicInstance } from '@gpuix/react'
import { pageInTarget, type FindRowInfo } from '../find/jump.ts'
import type { usePaneAccess } from '../state.ts'
import { loadEarlier } from './store.ts'
import { pinRowIndex, usePinJump } from './pinJump.ts'

export function usePinJumpLanding({ pane, threadId, rows, lead, list, renderer, mountWindow, setAtTail, paneHeight, rowHeight }: {
  pane: ReturnType<typeof usePaneAccess>
  threadId: string | null
  rows: readonly FindRowInfo[]
  lead: number
  list: RefObject<PublicInstance | null>
  renderer: { scrollToItem?: (id: number, index: number, offset?: number) => void }
  mountWindow: { reveal: (index: number) => void }
  setAtTail: (tail: boolean) => void
  paneHeight: number
  rowHeight: (item: number) => number
}) {
  const jump = usePinJump(pane.id)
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
      if (index < 0) return
      landed.current = jump.generation
      setAtTail(false)
      mountWindow.reveal(index)
      // Place the row a third down: scrollToItem's offset is where the
      // viewport top sits inside the item, so walk back over earlier rows.
      let [item, offset] = [index + lead, -Math.round(height / 3)]
      while (offset < 0 && item > 0) { item--; offset += rowHeight(item) }
      renderer.scrollToItem?.(list.current.id, item, Math.max(0, offset))
    })
    return () => { cancelled = true }
  }, [jump?.generation, threadId])
}
