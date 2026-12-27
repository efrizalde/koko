// Where a page sits on the phone's screen, zoomed or not, and where a touch lands on it. Pure, so it is testable.
import { pageBox, type Box } from "../../../../packages/koko-client/src/browserLive.ts";

/** How the picture is enlarged: `scale` times, then moved by `x` and `y` points. */
export type Zoom = { scale: number; x: number; y: number };
export const NO_ZOOM: Zoom = { scale: 1, x: 0, y: 0 };
export const MOST_ZOOM = 5;

type Size = { width: number; height: number };

/** The whole page, from the top and centred across. */
export function fitPage(slot: Size, page: Size): Box {
  return { ...pageBox({ x: 0, y: 0, ...slot }, page), y: 0 };
}

const clamp = (value: number, least: number, most: number) => {
  "worklet";
  return Math.max(least, Math.min(most, value));
};

/** Keep the page covering the screen it can cover, so it can't be lost off an edge. */
export function heldZoom(zoom: Zoom, fit: Box, slot: Size): Zoom {
  "worklet";
  const scale = clamp(zoom.scale, 1, MOST_ZOOM);
  const along = (offset: number, start: number, length: number, room: number) => {
    const long = length * scale;
    // Narrower than the screen: centred where it would be without zoom. Longer: either end may reach its edge.
    return long <= room ? clamp(offset, 0 - start * scale, room - long - start * scale) : clamp(offset, room - long - start * scale, 0 - start * scale);
  };
  return scale === 1 ? { scale: 1, x: 0, y: 0 } : { scale, x: along(zoom.x, fit.x, fit.width, slot.width), y: along(zoom.y, fit.y, fit.height, slot.height) };
}

/** Zoom by `factor` around a point that stays under the fingers. */
export function zoomAt(from: Zoom, factor: number, x: number, y: number, fit: Box, slot: Size): Zoom {
  "worklet";
  const scale = clamp(from.scale * factor, 1, MOST_ZOOM);
  const grown = scale / from.scale;
  return heldZoom({ scale, x: x - (x - from.x) * grown, y: y - (y - from.y) * grown }, fit, slot);
}

/** A touch as a place on the page, from 0 to 1 each way; null beside it. */
export function touchOnPage(x: number, y: number, zoom: Zoom, fit: Box): { x: number; y: number } | null {
  const place = { x: ((x - zoom.x) / zoom.scale - fit.x) / Math.max(1, fit.width), y: ((y - zoom.y) / zoom.scale - fit.y) / Math.max(1, fit.height) };
  return place.x >= 0 && place.x <= 1 && place.y >= 0 && place.y <= 1 ? place : null;
}
