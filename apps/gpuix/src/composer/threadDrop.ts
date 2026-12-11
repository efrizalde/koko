// Composers a dragged thread can land on. Each composer publishes its card's
// window rect and a drop handler; the split drag consults this registry so a
// thread dropped on a composer becomes a mention instead of a split.
import { useSyncExternalStore } from 'react'
import type { LayoutRect } from '../native/layout.ts'

type Target = { rect: LayoutRect; onDrop: (threadId: string) => void }

const targets = new Map<string, Target>()
let hover: string | null = null
const listeners = new Set<() => void>()

function publish() {
  for (const listener of listeners) listener()
}

export function registerComposerDrop(key: string, rect: LayoutRect, onDrop: (threadId: string) => void) {
  targets.set(key, { rect, onDrop })
}

export function unregisterComposerDrop(key: string) {
  targets.delete(key)
  if (hover === key) {
    hover = null
    publish()
  }
}

/** The composer under the point, if any (the last registered wins ties). */
export function composerDropAt(x: number, y: number): string | null {
  let found: string | null = null
  for (const [key, target] of targets) {
    const r = target.rect
    if (x >= r.x && x <= r.x + r.width && y >= r.y && y <= r.y + r.height) found = key
  }
  return found
}

export function setComposerDropHover(key: string | null) {
  if (hover === key) return
  hover = key
  publish()
}

export function dropThreadOnComposer(key: string, threadId: string) {
  targets.get(key)?.onDrop(threadId)
}

/** Whether a dragged thread is hovering this composer right now. */
export function useComposerDropHover(key: string): boolean {
  return useSyncExternalStore(
    (listener) => {
      listeners.add(listener)
      return () => {
        listeners.delete(listener)
      }
    },
    () => hover === key,
  )
}
