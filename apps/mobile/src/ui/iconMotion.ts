// Glyph-level press motion for IconButton, by icon family. The Tap container
// already scales the whole 44 pt target to 0.96 on press-in; the glyph adds
// only the motion its meaning implies (a refresh turns, a chevron leans the
// way it points, send lifts off), and every other glyph stays put so the
// feedback never doubles up. Press-in only, released with the finger: no
// loops, nothing runs on its own. Pure data so tests can pin the families.
import type { IconName } from "./icons";

export type GlyphTransform =
  | { translateX: number }
  | { translateY: number }
  | { rotate: string };

const PRESS: Partial<Record<IconName, GlyphTransform[]>> = {
  // Turning things turn.
  "arrow.clockwise": [{ rotate: "120deg" }],
  "arrow.counterclockwise": [{ rotate: "-120deg" }],
  "arrow.triangle.2.circlepath": [{ rotate: "120deg" }],
  "camera.rotate": [{ rotate: "90deg" }],
  safari: [{ rotate: "30deg" }],
  "clock.arrow.circlepath": [{ rotate: "-60deg" }],
  plus: [{ rotate: "45deg" }],
  "plus.circle.fill": [{ rotate: "45deg" }],
  xmark: [{ rotate: "90deg" }],
  "xmark.circle": [{ rotate: "90deg" }],
  "slider.horizontal.3": [{ translateX: 2 }],
  gearshape: [{ rotate: "30deg" }],
  // Directional glyphs lean where they point.
  "chevron.left": [{ translateX: -2 }],
  "arrow.left": [{ translateX: -2 }],
  "arrow.turn.up.left": [{ translateX: -2 }],
  "chevron.right": [{ translateX: 2 }],
  "arrow.turn.down.right": [{ translateX: 2 }],
  "chevron.up": [{ translateY: -2 }],
  "arrow.up": [{ translateY: -2 }],
  "chevron.down": [{ translateY: 2 }],
  "arrow.up.right": [{ translateX: 2 }, { translateY: -2 }],
  "arrow.down.right.and.arrow.up.left": [{ translateX: 1 }, { translateY: 1 }],
  "arrow.up.circle.fill": [{ translateY: -2 }],
  "arrow.down.circle.fill": [{ translateY: 2 }],
  "arrow.down.to.line": [{ translateY: 2 }],
  "arrow.right.to.line": [{ translateX: 2 }],
  "arrow.left.arrow.right": [{ translateX: 2 }],
  "backward.end": [{ translateX: -2 }],
  "location.north": [{ translateX: 1 }, { translateY: -2 }],
  "chevron.down.circle": [{ translateY: 2 }],
  "chevron.up.circle": [{ translateY: -2 }],
  // Send lifts toward its corner; share rises out of its tray.
  paperplane: [{ translateX: 2 }, { translateY: -2 }],
  "square.and.arrow.up": [{ translateY: -2 }],
  "tray.and.arrow.up": [{ translateY: -2 }],
  "arrow.down.circle": [{ translateY: 2 }],
  "tray.and.arrow.down": [{ translateY: 2 }],
  "square.and.arrow.down": [{ translateY: 2 }],
  "arrow.up.doc": [{ translateY: -2 }],
  "arrowshape.up": [{ translateY: -2 }],
  // Panels lean toward the edge they open.
  "sidebar.left": [{ translateX: -2 }],
  "sidebar.leading": [{ translateX: -2 }],
  "sidebar.right": [{ translateX: 2 }],
  "sidebar.trailing": [{ translateX: 2 }],
  // Destructive and editing glyphs tip, never shake.
  trash: [{ rotate: "-8deg" }],
  pencil: [{ rotate: "-8deg" }],
  "square.and.pencil": [{ rotate: "-8deg" }],
  eraser: [{ rotate: "-8deg" }],
  "pencil.line": [{ rotate: "-8deg" }],
  "key.slash": [{ rotate: "-8deg" }],
  flag: [{ rotate: "-8deg" }],
  "wand.and.stars": [{ rotate: "-8deg" }],
  pin: [{ translateY: 1 }],
  "pin.fill": [{ translateY: 1 }],
};

/**
 * The glyph transform while pressed. At rest (or under Reduce Motion) it is
 * the same shape zeroed, so the CSS transition interpolates key for key
 * instead of snapping between mismatched transform lists.
 */
export function iconPressTransform(
  name: IconName,
  pressed: boolean,
  reduced: boolean,
): GlyphTransform[] {
  const target = PRESS[name] ?? [];
  if (pressed && !reduced) return target;
  return target.map((part) =>
    "rotate" in part ? { rotate: "0deg" } : "translateX" in part ? { translateX: 0 } : { translateY: 0 },
  );
}
