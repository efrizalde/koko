// Find in thread (#297): the transcript side of a jump, and the reading position kept while the bar is open.
//
// 1. A new target is paged in (`pageInTarget`: ordinary older-history pages, so settled turns keep their objects and row
//    keys and the transcript's own prepend logic holds the reader's place).
// 2. Its row is found (`findRowIndex`); a folded code block in an answer opens first.
// 3. If the block drawing the match is already in view nothing scrolls. Otherwise the row is revealed through the virtual
//    rows (`mountWindow.reveal` + `scrollToItem`) and, once the marked element reports bounds, placed a third of the way
//    down, below the bar. The folds around it open themselves (`find/mark.ts`), at once.
// 4. Closing the bar returns to where the reader was when it opened, unless they scrolled meanwhile.
import { useEffect, useRef, useState, type RefObject } from 'react'
import type { PublicInstance } from '@gpuix/react'
import { observeElementBounds, type LayoutRect } from '../native/layout.ts'
import { composerCardRects } from '../composer/height.ts'
import { loadEarlier } from '../transcript/store.ts'
import type { usePaneAccess } from '../state.ts'
import { FIND_BAR_CLEARANCE } from './FindBar.tsx'
import { findRowIndex, pageInTarget, type FindRowInfo } from './jump.ts'
import { findMarkNode, findMarkOffset, onFindMark } from './mark.ts'
import { closeFind as closeFindFor, useFind } from './store.ts'
import type { FindTarget } from './model.ts'
import { listScrollTop } from '../native/listScroll.ts'

type Renderer = {
  scrollToItem?: (id: number, index: number, offset?: number) => void
  getListScrollTop?: (id: number) => number[] | null
  getElementBounds?: (id: number) => LayoutRect | null
  getPaintedHighlights?: () => { text: string; start: number; end: number; active: boolean }[]
}

/** `KOKO_FIND_PROBE=1` (the on-screen check, `find.verify.ts`): after a jump settles, print the active wash the window painted. */
const PROBE = process.env.KOKO_FIND_PROBE === '1'
function probe(renderer: Renderer, generation: number, timing: Record<string, number>) {
  if (!PROBE) return
  setTimeout(() => {
    const painted = renderer.getPaintedHighlights?.() ?? []
    const active = painted.find((match) => match.active)
    console.error(`[find-probe] ${JSON.stringify({ generation, ...timing, washes: painted.length, active: active ? { text: active.text, start: active.start, end: active.end } : null })}`)
  }, 250)
}

/** Whether `rect` sits in the part of the viewport the reader sees: below the bar, above the composer. */
function inView(rect: LayoutRect, viewport: LayoutRect): boolean {
  const covers = composerCardRects().filter((card) => card.x < viewport.x + viewport.width && card.x + card.width > viewport.x)
  const bottom = Math.min(viewport.y + viewport.height, ...covers.map((card) => card.y)) - 8
  return rect.y >= viewport.y + FIND_BAR_CLEARANCE && rect.y + Math.min(rect.height, 40) <= bottom
}

export function useFindJump({ pane, threadId, rows, rowKeys, lead, count, list, surface, renderer, mountWindow, currentAnchor, atTail, setAtTail, expandCode, rowHeight }: {
  pane: ReturnType<typeof usePaneAccess>
  threadId: string | null
  rows: readonly FindRowInfo[]
  rowKeys: readonly string[]
  lead: number
  count: number
  list: RefObject<PublicInstance | null>
  surface: PublicInstance | null
  renderer: Renderer
  mountWindow: { reveal: (index: number) => void }
  currentAnchor?: () => readonly number[] | null
  atTail: boolean
  setAtTail: (tail: boolean) => void
  expandCode: (partKey: string) => void
  /** A list item's height as laid out (or its estimate), by list index. */
  rowHeight: (item: number) => number
}): { open: boolean; noteScroll: () => void } {
  const open = useFind((session) => !!session && session.threadId === threadId, pane.id)
  const target = useFind((session) => (session && session.threadId === threadId ? session.target : null), pane.id)
  const query = useFind((session) => session?.searched ?? '', pane.id)
  const [located, setLocated] = useState<FindTarget | null>(null)
  const live = useRef({ rows, rowKeys, count, atTail })
  live.current = { rows, rowKeys, count, atTail }

  // The bar on another thread than the pane's closes.
  const sessionThread = useFind((session) => session?.threadId ?? null, pane.id)
  useEffect(() => { if (sessionThread && threadId && sessionThread !== threadId && !pane.frozen) closeFindFor(pane.id) }, [sessionThread, threadId])

  // Where the reader was when the bar opened.
  const saved = useRef<{ key: string; offset: number; tail: boolean } | null>(null)
  const moved = useRef(false)
  const wasOpen = useRef(false)
  useEffect(() => {
    const node = list.current
    if (open && !wasOpen.current) {
      const anchor = currentAnchor?.() ?? (node ? listScrollTop(renderer, node.id) : null)
      const { rowKeys: keys, atTail: tail } = live.current
      saved.current = anchor ? { key: keys[Math.max(0, anchor[0]! - lead)] ?? '', offset: anchor[1]!, tail } : null
      moved.current = false
    } else if (!open && wasOpen.current) {
      const back = saved.current
      saved.current = null
      setLocated(null)
      if (back && !moved.current && node && !pane.frozen) {
        const { rowKeys: keys, count: total } = live.current
        const index = keys.indexOf(back.key)
        if (back.tail) { mountWindow.reveal(keys.length); renderer.scrollToItem?.(node.id, total); setAtTail(true) }
        else if (index >= 0) { mountWindow.reveal(index); renderer.scrollToItem?.(node.id, index + lead, back.offset) }
      }
    }
    wasOpen.current = open
  }, [open])

  // 1. Page the target in.
  useEffect(() => {
    if (!target || pane.frozen) return
    let cancelled = false
    const started = performance.now()
    jumpStarted.current = started
    void pageInTarget(target, {
      blocks: () => pane.get().open.blocks,
      hasEarlier: () => pane.get().open.nextBeforeSeq != null,
      loadEarlier: () => loadEarlier(pane.id),
      cancelled: () => cancelled,
    }).then((pages) => { if (!cancelled) { pagedIn.current = { pages, ms: performance.now() - started }; setLocated(target) } })
    return () => { cancelled = true }
  }, [target?.generation])

  // 2–3. Find its row, then bring the match into view.
  const placed = useRef(0)
  const jumpStarted = useRef(0)
  const pagedIn = useRef({ pages: 0, ms: 0 })
  const timing = (reason: string, attempts: number) => ({ pages: pagedIn.current.pages, pagingMs: Math.round(pagedIn.current.ms), settledMs: Math.round(performance.now() - jumpStarted.current), attempts, reason: reason === 'view' ? 1 : reason === 'timeout' ? 2 : 0 })
  const stopPlacing = useRef<(() => void) | null>(null)
  useEffect(() => () => stopPlacing.current?.(), [])
  useEffect(() => {
    if (!located || placed.current === located.generation || !list.current || !surface) return
    const { index, expand } = findRowIndex(rows, located, query)
    if (index < 0) return
    if (expand) { expandCode(expand); return }
    placed.current = located.generation
    stopPlacing.current?.()
    const target = list.current.id
    const viewport = () => renderer.getElementBounds?.(surface.id) ?? null
    const already = findMarkNode(pane.id, located.generation)
    const at = (rect: LayoutRect | null | undefined): LayoutRect | null => {
      if (!rect) return null
      const dy = Math.min(findMarkOffset(pane.id, located.generation), Math.max(0, rect.height - 24))
      return { ...rect, y: rect.y + dy, height: Math.min(rect.height - dy, 24) }
    }
    const shown = at(already && renderer.getElementBounds?.(already.id))
    const view = viewport()
    if (shown && view && inView(shown, view)) { probe(renderer, located.generation, timing('shown', 0)); return }
    setAtTail(false)
    mountWindow.reveal(index)
    renderer.scrollToItem?.(target, index + lead, 0)
    // Place from the marked element's bounds. `top` is where the viewport's top sits relative to the target row's top (0
    // after the reveal above); each placement moves it by the element's distance from where it should be, and a negative
    // `top` lands in the rows above. A read that is not repainted yet gives the same answer again, so placing is
    // idempotent. Stop once it is in view, after three moves, or when nothing reports (a block with no text to mark stays
    // at the top of the viewport).
    let attempts = 0, top = 0
    let recheck: ReturnType<typeof setTimeout> | undefined
    let stopBounds: (() => void) | null = null
    const read = () => { const node = findMarkNode(pane.id, located.generation); return node ? renderer.getElementBounds?.(node.id) ?? null : null }
    const place = (element: LayoutRect | null) => {
      const rect = at(element)
      const box = viewport()
      if (!rect || !box || rect.height <= 0) return
      if (inView(rect, box) && attempts > 0) { stop('view'); return }
      if (attempts >= 3) { stop('attempts'); return }
      attempts++
      const desired = FIND_BAR_CLEARANCE + Math.max(0, (box.height - FIND_BAR_CLEARANCE) / 3 - 24)
      top += rect.y - box.y - desired
      let [item, offset] = [index + lead, top]
      while (offset < 0 && item > 0) { item--; offset += rowHeight(item) }
      renderer.scrollToItem?.(target, item, Math.max(0, offset))
      clearTimeout(recheck)
      recheck = setTimeout(() => place(read()), 50)
    }
    const watch = (node: PublicInstance) => { stopBounds?.(); stopBounds = observeElementBounds(renderer, node.id, (event) => setTimeout(() => place(event.rect), 0)) }
    const mark = findMarkNode(pane.id, located.generation)
    const stopMarks = onFindMark(pane.id, located.generation, watch)
    if (mark) watch(mark)
    const timer = setTimeout(() => stop('timeout'), 1500)
    const stop = (reason = 'replaced') => {
      clearTimeout(timer); clearTimeout(recheck); stopBounds?.(); stopBounds = null; stopMarks()
      if (stopPlacing.current === stop) { stopPlacing.current = null; probe(renderer, located.generation, timing(reason, attempts)) }
    }
    stopPlacing.current = stop
  }, [located, rows, surface, query])

  return { open, noteScroll: () => { if (open) moved.current = true } }
}
