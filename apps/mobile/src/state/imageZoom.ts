// Zoom geometry for the full-screen image viewer. Pure rules so the
// tap-point and pan-limit math is testable without a device. The worklets
// in the viewer call these same functions, so the tested rule is the
// shipped rule.
//
// The image is shown with resizeMode "contain": at fit scale it occupies a
// centered rect inside the view, letterboxed on one axis unless the aspect
// ratios match. Every limit below follows that contained rect, not the
// window, or a wide or narrow image can be dragged into its blank margins.

export type Size = { width: number; height: number };

/** The rect a contained image occupies at fit scale, centered in the view. Unknown natural size falls back to the whole view. */
export function containedImageSize(natural: Size | null, view: Size): Size {
  "worklet";
  // A nonsensical natural size is unknown, not a rect: an infinite width
  // would fit to a zero size and pin every pan at the center.
  if (
    !natural ||
    !Number.isFinite(natural.width) ||
    !Number.isFinite(natural.height) ||
    natural.width <= 0 ||
    natural.height <= 0 ||
    !Number.isFinite(view.width) ||
    !Number.isFinite(view.height) ||
    view.width <= 0 ||
    view.height <= 0
  )
    return view;
  const fit = Math.min(view.width / natural.width, view.height / natural.height);
  return { width: natural.width * fit, height: natural.height * fit };
}

/**
 * How far the image center may move from the view center on each axis at a
 * scale. Where the zoomed image is smaller than the view the limit is 0,
 * so it stays centered on that axis instead of sliding into the margin.
 */
export function panLimits(contained: Size, view: Size, scale: number): { x: number; y: number } {
  "worklet";
  if (
    !Number.isFinite(contained.width) ||
    !Number.isFinite(contained.height) ||
    !Number.isFinite(view.width) ||
    !Number.isFinite(view.height) ||
    !Number.isFinite(scale) ||
    contained.width < 0 ||
    contained.height < 0 ||
    view.width < 0 ||
    view.height < 0 ||
    scale <= 0
  )
    return { x: 0, y: 0 };
  return {
    x: Math.max(0, (contained.width * scale - view.width) / 2),
    y: Math.max(0, (contained.height * scale - view.height) / 2),
  };
}

/** An offset clamped so the zoomed image never leaves blank background on a side it should cover. */
export function clampPanOffset(
  offset: { x: number; y: number },
  contained: Size,
  view: Size,
  scale: number,
): { x: number; y: number } {
  "worklet";
  const limit = panLimits(contained, view, scale);
  return {
    x: Math.max(-limit.x, Math.min(limit.x, offset.x)) || 0,
    y: Math.max(-limit.y, Math.min(limit.y, offset.y)) || 0,
  };
}

/**
 * Where a double-tap lands: zooming in keeps the tapped point under the
 * finger as the image scales about the view center, clamped to the pan
 * limits; zooming back out returns to fit, centered.
 */
export function doubleTapZoom({
  tap,
  view,
  contained,
  scale,
  offset,
  targetScale,
}: {
  tap: { x: number; y: number };
  view: Size;
  contained: Size;
  scale: number;
  offset: { x: number; y: number };
  targetScale: number;
}): { scale: number; x: number; y: number } {
  "worklet";
  if (!Number.isFinite(targetScale) || targetScale <= 1) return { scale: 1, x: 0, y: 0 };
  const ratio = targetScale / (Number.isFinite(scale) && scale > 0 ? scale : 1);
  const next = clampPanOffset(
    {
      x: (tap.x - view.width / 2) * (1 - ratio) + offset.x * ratio,
      y: (tap.y - view.height / 2) * (1 - ratio) + offset.y * ratio,
    },
    contained,
    view,
    targetScale,
  );
  return { scale: targetScale, x: next.x, y: next.y };
}
