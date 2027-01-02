// One stacking order for every floating layer over a native video or page.
// Bands decide first, so a notice stays above a dialog opened after it and a
// card stays under the large picture viewer. Inside a band, the layer that
// opened later (the larger sequence) sits in front. A page inside a layer
// carries that layer's order, so only layers in front of it cut it out.
export type OcclusionBand = 'preview' | 'card' | 'dialog' | 'notice'

const BAND: Record<OcclusionBand, number> = { preview: 1, card: 2, dialog: 3, notice: 4 }

/** Sequence values stay far below this step, so bands never overlap. */
const BAND_STEP = 1_000_000_000

export function occlusionOrder(band: OcclusionBand, sequence: number): number {
  return BAND[band] * BAND_STEP + sequence
}
