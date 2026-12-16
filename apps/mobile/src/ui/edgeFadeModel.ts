// Which edges of a capped scroller dissolve: only an edge with more content
// beyond it, top and bottom independently. Pure, so the rule is testable.
export interface EdgeFadeState {
  top: boolean;
  bottom: boolean;
}

const EPSILON = 1;

export function edgeFadeState(offsetY: number, viewportHeight: number, contentHeight: number): EdgeFadeState {
  if (viewportHeight <= 0 || contentHeight <= viewportHeight + EPSILON) return { top: false, bottom: false };
  return {
    top: offsetY > EPSILON,
    bottom: offsetY + viewportHeight < contentHeight - EPSILON,
  };
}
