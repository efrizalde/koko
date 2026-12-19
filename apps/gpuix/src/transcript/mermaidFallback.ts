// What a Mermaid fence shows when its picture cannot be drawn. The renderer is a hidden web document, so without an embedded
// web view (`webHost.available` false) every diagram stays its source; a diagram that failed to draw says so differently.
export type DiagramStatus = 'loading' | 'ready' | 'failed' | 'unsupported'

/** The label in the code header while there is no picture to switch to. */
export function diagramLabel(status: DiagramStatus): string {
  return status === 'loading' ? 'Rendering diagram…' : status === 'unsupported' ? 'Mermaid diagram' : 'Mermaid source'
}
/** The note under the source, or null when there is nothing to explain. */
export function diagramNote(status: DiagramStatus): string | null {
  if (status === 'unsupported') return "Diagrams can't be drawn on this platform yet. Copy the source to view it elsewhere."
  if (status === 'failed') return 'Preview unavailable. You can still copy the source.'
  return null
}

/** What the card body shows: the picture, a quiet placeholder while it renders, or the source.
 *  Source appears only on failure, on a platform that cannot draw, or when asked for. */
export type DiagramBody = 'image' | 'placeholder' | 'source'
export function diagramBody(status: DiagramStatus, source: boolean): DiagramBody {
  if (source || status === 'failed' || status === 'unsupported') return 'source'
  return status === 'ready' ? 'image' : 'placeholder'
}
export type DiagramSize = { width: number; height: number }

/** The height the picture itself takes in the card: its own ratio, capped at the canvas maximum. */
export function diagramImageHeight(innerWidth: number, maxHeight: number, size: DiagramSize): number {
  return Math.min(maxHeight, innerWidth * size.height / size.width)
}

/** Sizes of diagrams already drawn this session, by source. Layout does not depend on theme, so a
 *  size learned in one theme reserves the exact box in the other, and on every later mount. */
const knownSizes = new Map<string, DiagramSize>()
export function rememberDiagramSize(code: string, size: DiagramSize): void {
  if (!(size.width > 0 && size.height > 0)) return
  knownSizes.delete(code)
  knownSizes.set(code, size)
  while (knownSizes.size > 64) knownSizes.delete(knownSizes.keys().next().value!)
}
export function knownDiagramSize(code: string): DiagramSize | undefined {
  return knownSizes.get(code)
}

/** The box reserved while rendering. With a known size it is the picture's exact height, so the
 *  swap cannot move the card. First time out the size is unknowable before the draw, so reserve a
 *  wide-diagram ratio instead, floored and capped like the picture, which bounds the one jump. */
export function diagramPlaceholderHeight(innerWidth: number, maxHeight: number, known?: DiagramSize): number {
  if (known && known.width > 0 && known.height > 0) return diagramImageHeight(innerWidth, maxHeight, known)
  return Math.max(96, Math.min(maxHeight, Math.round(innerWidth * 9 / 16)))
}
