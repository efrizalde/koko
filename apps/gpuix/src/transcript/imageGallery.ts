// Grouping a reply's images into a gallery strip (#173): a run of two or more consecutive images renders as one
// strip of bounded tiles instead of stacked full-width blocks; a lone image keeps its current presentation. Text,
// code and anything else between images breaks a run, and so does a video reference (it keeps its own card).
// Pure helpers only — the strip itself is `ImageGallery.tsx`.
import { audioReference, videoReference } from '../../../../packages/koko-client/src/responseImages.ts'

/** A gallery tile: fixed, so a strip never shifts layout while its images load. Four fit the 736 px column. */
export const GALLERY_TILE = { width: 168, height: 126, gap: 8, perRow: 4 } as const
/** The estimate a lone reply image has always carried (its 280 px box plus margins). */
export const SINGLE_IMAGE_ESTIMATE = 234
/** A strip's own top and bottom margins, matching a lone image's. */
const STRIP_MARGINS = 24

/** The virtual-row height a run of `count` images is estimated at: stacked singles below two, tile rows above. */
export function galleryEstimate(count: number): number {
  if (count < 2) return count * SINGLE_IMAGE_ESTIMATE
  const rows = Math.ceil(count / GALLERY_TILE.perRow)
  return rows * GALLERY_TILE.height + (rows - 1) * GALLERY_TILE.gap + STRIP_MARGINS
}

/** Whether a reply image source may join a strip: a video reference keeps its own card and breaks runs. */
export const galleryEligible = (source: string): boolean => !videoReference(source) && !audioReference(source)

/** The length of the run of eligible images starting at `index` (0 when the item there is not one). */
export function imageRunLength<T>(items: readonly T[], index: number, isImage: (item: T) => boolean): number {
  let length = 0
  while (index + length < items.length && isImage(items[index + length]!)) length++
  return length
}

export type ImageRun<T> = { kind: 'gallery'; items: T[] } | { kind: 'single'; item: T } | { kind: 'other'; item: T }

/** A sequence split into gallery runs (two or more images), lone images, and everything else, in order. */
export function groupImageRuns<T>(items: readonly T[], isImage: (item: T) => boolean): ImageRun<T>[] {
  const runs: ImageRun<T>[] = []
  for (let i = 0; i < items.length;) {
    const length = imageRunLength(items, i, isImage)
    if (length >= 2) { runs.push({ kind: 'gallery', items: items.slice(i, i + length) }); i += length }
    else if (length === 1) { runs.push({ kind: 'single', item: items[i]! }); i++ }
    else { runs.push({ kind: 'other', item: items[i]! }); i++ }
  }
  return runs
}

/**
 * The viewer's next stop: from `current` (an index into the strip), the nearest viewable tile in `direction`,
 * clamped at the ends. Tiles still loading or failed are skipped — they keep their card in the strip. Returns
 * `current` when there is nowhere to go.
 */
export function stepViewable(viewable: readonly number[], current: number, direction: 1 | -1): number {
  const at = viewable.indexOf(current)
  if (at < 0) return current
  return viewable[Math.min(viewable.length - 1, Math.max(0, at + direction))] ?? current
}
