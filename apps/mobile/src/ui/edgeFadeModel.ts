// Which edges of a capped scroller dissolve: only an edge with more content
// beyond it, top and bottom independently. Pure, so the rule is testable.
export interface EdgeFadeState {
  top: boolean;
  bottom: boolean;
}

const EPSILON = 1;

/**
 * How a cut edge reads. The dissolving ramp veils the rows it covers, so a
 * solid material (Reduce Transparency or Increase Contrast, see
 * `useMaterial`) swaps it for a defined hairline at the cut: the scroll
 * affordance stays, the text keeps full contrast.
 */
export function edgeFadeTreatment(solid: boolean): "ramp" | "edge" {
  return solid ? "edge" : "ramp";
}

export function edgeFadeState(offsetY: number, viewportHeight: number, contentHeight: number): EdgeFadeState {
  if (viewportHeight <= 0 || contentHeight <= viewportHeight + EPSILON) return { top: false, bottom: false };
  return {
    top: offsetY > EPSILON,
    bottom: offsetY + viewportHeight < contentHeight - EPSILON,
  };
}

// Transparent menus already have their own backdrop. Never compose invalid
// hex stops from named colors, which Android can render as black bands.
// Short hex fills expand first, so #fff fades like #ffffff.
export function edgeFadeStops(fill: string): [string, string] | null {
  const short = /^#([0-9a-f]{3,4})$/i.exec(fill);
  const hex = short ? `#${[...short[1]!].map((digit) => digit + digit).join("")}` : fill;
  if (!/^#[0-9a-f]{6}([0-9a-f]{2})?$/i.test(hex)) return null;
  return [hex, hex.slice(0, 7) + "00"];
}
