// Whether a fullscreen layer is open (the image preview, a visual viewer,
// an app view): stray typing (#255) stands down while one covers the
// window, since the layer owns the keyboard (Escape, zoom, paging). Layers
// note themselves on mount; each mounts only while open.
let open = 0

/** A fullscreen layer opened (`true`) or closed (`false`). Callers pair them. */
export function noteFullscreenLayer(opened: boolean) {
  open = Math.max(0, open + (opened ? 1 : -1))
}

export const fullscreenLayerOpen = () => open > 0
