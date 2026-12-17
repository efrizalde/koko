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
/** The box reserved while rendering, so the picture replacing it does not collapse the card:
 *  a wide-diagram ratio, capped at the canvas maximum height. */
export function diagramPlaceholderHeight(innerWidth: number, maxHeight: number): number {
  return Math.max(96, Math.min(maxHeight, Math.round(innerWidth * 9 / 16)))
}
