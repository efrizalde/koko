// What an SVG fence shows when its picture cannot be drawn: the source stays readable, and the
// note says why in plain words. A drawn picture can still carry a note when sanitizing had to
// simplify it ("filters removed"), so the simplification is never silent.
import type { SvgFenceResult } from '../../../../packages/koko-client/src/svgFence.ts'

export type SvgStatus = 'ready' | 'oversized' | 'empty' | 'invalid'

export function svgStatus(result: SvgFenceResult): SvgStatus {
  return result.kind === 'picture' ? 'ready' : result.reason
}

/** The label in the code header while there is no picture to switch to. */
export function svgLabel(status: SvgStatus): string {
  return status === 'ready' ? 'SVG picture' : 'SVG source'
}

/** The note under the block, or null when there is nothing to explain. */
export function svgNote(result: SvgFenceResult): string | null {
  if (result.kind === 'picture') {
    const notes = result.picture.notes
    return notes.length ? `Simplified for safe display: ${notes.join(', ')}.` : null
  }
  if (result.reason === 'oversized') return 'Too large to draw safely. Showing the source; copy it to view it elsewhere.'
  if (result.reason === 'empty') return 'Nothing drawable was found in this SVG. Showing the source.'
  return "This SVG couldn't be drawn safely. Showing the source."
}
