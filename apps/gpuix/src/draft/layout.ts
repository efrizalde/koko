import type { StyleDesc } from '@gpuix/react'

/**
 * The new chat screen's outer wrapper and the layer that fills it. The live wrapper carries no width, height or
 * flex-basis, so an ancestor's intrinsic measurement never walks the headline, composer and pick-up; the inner layer is
 * pinned to it and gets a definite box before percentage widths resolve.
 */
export function draftLayoutShell(frozen: boolean, gutter: number): { outer: StyleDesc; inner: StyleDesc } {
  return {
    outer: frozen
      ? { position: 'absolute', left: 0, right: 0, top: 0, bottom: 0, pointerEvents: 'none', display: 'flex', flexDirection: 'column' }
      : { position: 'relative', display: 'flex', flexDirection: 'column', flexGrow: 1, minHeight: 0 },
    inner: { position: 'absolute', left: 0, right: 0, top: 0, bottom: 0, display: 'flex', flexDirection: 'column', paddingLeft: gutter, paddingRight: gutter },
  }
}
