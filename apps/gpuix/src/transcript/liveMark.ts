import { useEffect, useState } from 'react'
import { toolLine, toolVisualKind, type ToolActivityKind } from '../../../../packages/koko-client/src/toolActivity.ts'
import type { Block } from '../../../../packages/koko-client/src/transcript.ts'
import type { PixelMarkKind } from '../kit/pixelMarks.ts'

const MARK: Partial<Record<ToolActivityKind, PixelMarkKind>> = {
  read: 'read', list: 'read', search: 'search', command: 'run', edit: 'edit', write: 'edit', delete: 'edit', move: 'edit', fetch: 'web', delegate: 'agents',
}

/** The mark for the newest call still in flight, or null while the agent thinks or runs something without a mark. */
export function liveMark(work: readonly Block[]): PixelMarkKind | null {
  for (let i = work.length - 1; i >= 0; i--) {
    const block = work[i]!
    if (block.kind !== 'tool' || block.complete) continue
    const line = toolLine(block.call, false)
    return toolVisualKind(block.call, line) === 'web' ? 'web' : MARK[line.kind] ?? null
  }
  return null
}

/** `value` once it has held for `ms`: a burst of quick calls keeps the mark that is up instead of flickering through them. */
export function useHeld<T>(value: T, ms = 400): T {
  const [held, setHeld] = useState(value)
  useEffect(() => {
    if (value === held) return
    const timer = setTimeout(() => setHeld(value), ms)
    return () => clearTimeout(timer)
  }, [value, held, ms])
  return held
}
