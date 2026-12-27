import { useGpuix, type PublicInstance } from '@gpuix/react'
import { createContext, useContext, useEffect, useRef, useState, type ReactNode } from 'react'
import { workPageState } from './workPageState.ts'
import { hasWindowSelection } from './quoteSelection.ts'
import { useFind } from '../find/store.ts'
import { observeElementBounds } from '../native/layout.ts'

export const WorkViewport = createContext({ top: 0, bottom: 0 })

type PageProps = {
  estimate: (index: number) => number
  start: number
  count: number
  gap: number
  render: (index: number) => ReactNode
}

/** A page stays in normal flow. Only its children leave the tree, so the
 * transcript still owns scrolling, tail following and keyboard navigation. */
function WorkPage({ start, count, gap, estimate, render, initial, finding, renderer }: PageProps & {
  initial: boolean
  finding: boolean
  renderer: object
}) {
  const node = useRef<PublicInstance>(null)
  const [visible, setVisible] = useState(initial)
  const [focused, setFocused] = useState(false)
  const mounted = visible || finding || focused
  const viewport = useContext(WorkViewport)
  const [initialHeight] = useState(() => {
    let total = (count - 1) * gap
    for (let i = start; i < start + count; i++) total += estimate(i)
    return total
  })
  const height = useRef(initialHeight)
  const state = useRef(initial ? 2 : 0)
  const live = useRef(mounted)
  live.current = mounted
  useEffect(() => {
    if (!node.current) return
    return observeElementBounds(renderer, node.current.id, ({ rect, clippedRect }) => {
      if (!rect) return
      if (live.current && rect.height > 0) height.current = rect.height
      const next = clippedRect?.height ? 2 : workPageState(rect.y, rect.height, viewport.top, viewport.bottom, state.current)
      if (next === state.current) return
      if (!next && hasWindowSelection() !== false && (renderer as { getSelectedText?(): string }).getSelectedText?.()) return
      const changed = !!next !== !!state.current
      state.current = next
      if (changed) setVisible(!!next)
    })
  }, [renderer, viewport])
  // Keep paint bounds available for focus reveal and jumping to a find match.
  const clipWorkPage = mounted && !finding && !focused
  return (
    <div ref={node} {...{ clipWorkPage }} onFocus={() => setFocused(true)} onBlur={() => setFocused(false)}
      style={{ width: '100%', display: 'flex', flexDirection: 'column', flexShrink: 0, gap, height: mounted ? undefined : height.current }}>
      {mounted && Array.from({ length: count }, (_, i) => render(start + i))}
    </div>
  )
}

export function WorkWindow({ count, estimate, gap = 0, pageSize, rowKey, matches, children }: {
  count: number
  gap?: number
  pageSize: number
  estimate: (index: number) => number
  rowKey: (index: number) => string
  matches: (index: number, seq: number) => boolean
  children: (index: number) => ReactNode
}) {
  const renderer = useGpuix()?.renderer
  const target = useFind(session => session?.target?.seq)
  if (count < 32 || !renderer || typeof (renderer as { addLayoutObserver?: unknown }).addLayoutObserver !== 'function') {
    return <>{Array.from({ length: count }, (_, index) => children(index))}</>
  }
  const pages = []
  for (let start = 0; start < count; start += pageSize) {
    let finding = false
    if (target != null) {
      for (let i = start; i < Math.min(start + pageSize, count); i++) {
        if (matches(i, target)) { finding = true; break }
      }
    }
    pages.push(<WorkPage key={rowKey(start)} start={start} count={Math.min(pageSize, count - start)}
      renderer={renderer} estimate={estimate} gap={gap} initial={start < pageSize * 2} finding={finding} render={children} />)
  }
  return <>{pages}</>
}
