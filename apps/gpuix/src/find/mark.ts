// Find in thread (#297): what a transcript block reads from the pane's find session. Every block lives under the
// transcript's `highlight` (all matches, quiet wash); the one block holding the active match declares its own `highlight`
// with `activeIndex` (the nearest declaration wins for its subtree), and registers its element so the transcript can
// scroll it into view. A fold that holds the target opens itself, at once (`skipCollapseMotion`), and only that fold.
import { useCallback, useEffect, useRef } from 'react'
import type { PublicInstance } from '@gpuix/react'
import type { ThreadFindPart } from '../../../../packages/koko-client/src/types.ts'
import { usePaneId } from '../state.ts'
import { skipCollapseMotion } from '../motion/kit.tsx'
import { useFind, type FindSession } from './store.ts'
import type { FindTarget } from './model.ts'

export type FindHighlight = { query: string; activeIndex?: number }

/** The transcript-wide wash: every match of the searched query. */
export const findWash = (session: FindSession | null): FindHighlight | null => session?.searched && session.hits.length ? { query: session.searched } : null

/** The active target when it is in block `seq`'s `part` (any part when omitted), else null. */
export function useFindTarget(seq: number | undefined, part?: ThreadFindPart | readonly ThreadFindPart[]): FindTarget | null {
  return useFind((session) => {
    const target = session?.target
    if (!target || seq === undefined || target.seq !== seq) return null
    if (part && (typeof part === 'string' ? part !== target.part : !part.includes(target.part))) return null
    return target
  })
}

/** The jump generation when the active target is in one of `blocks` (0 otherwise): a fold holding it opens. */
export function useFindInside(blocks: readonly { seq: number }[] | null | undefined): number {
  return useFind((session) => {
    const target = session?.target
    return target && blocks?.some((block) => block.seq === target.seq) ? target.generation : 0
  })
}

/** Open a closed fold when a jump lands inside it; each new jump to it opens it again. */
export function useOpenForFind(generation: number, open: boolean, setOpen: (open: boolean) => void) {
  useEffect(() => {
    if (!generation || open) return
    skipCollapseMotion()
    setOpen(true)
  }, [generation])
}

const marks = new Map<string, { generation: number; node: PublicInstance; dy: number }>()
const markListeners = new Set<{ paneId: string; generation: number; callback: (node: PublicInstance) => void }>()
/** Called when the element drawing the match of jump `generation` mounts (the transcript places it then). */
export function onFindMark(paneId: string, generation: number, callback: (node: PublicInstance) => void) {
  const entry = { paneId, generation, callback }
  markListeners.add(entry)
  return () => { markListeners.delete(entry) }
}
/** The element that draws the active match for the pane's current jump, once it is mounted. */
export function findMarkNode(paneId: string, generation: number): PublicInstance | null {
  const mark = marks.get(paneId)
  return mark && mark.generation === generation ? mark.node : null
}
/** How far below the marked element's top the match sits (a line deep in a code block), for placing it. */
export const findMarkOffset = (paneId: string, generation: number): number => {
  const mark = marks.get(paneId)
  return mark && mark.generation === generation ? mark.dy : 0
}

/** For the block that holds the active match: its `highlight` and a ref that registers its element. `activeIndex` is which
 *  match inside that element is the active one; null when the element shows no real text yet (a result still loading).
 *  `dy`: how far below the element's top the match's line is, when the element is tall (code). */
export function useFindMark(target: FindTarget | null, activeIndex: number | null, dy = 0): { highlight: FindHighlight | undefined; ref: ((node: PublicInstance | null) => void) | undefined } {
  const paneId = usePaneId()
  const query = useFind((session) => (target ? session?.searched ?? '' : ''))
  const live = !!target && activeIndex != null && activeIndex >= 0 && !!query
  const generation = target?.generation ?? 0
  const dyRef = useRef(dy)
  dyRef.current = dy
  const mark = marks.get(paneId)
  if (mark && mark.generation === generation) mark.dy = dy
  const ref = useCallback((node: PublicInstance | null) => {
    if (node) {
      marks.set(paneId, { generation, node, dy: dyRef.current })
      for (const entry of markListeners) if (entry.paneId === paneId && entry.generation === generation) entry.callback(node)
    }
    else if (marks.get(paneId)?.generation === generation) marks.delete(paneId)
  }, [paneId, generation])
  if (!live) return { highlight: undefined, ref: undefined }
  return { highlight: { query, activeIndex: activeIndex! }, ref }
}
