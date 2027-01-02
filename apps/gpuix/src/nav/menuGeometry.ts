// Pointer geometry for nested menus. Painted bounds only (window coordinates), so a submenu flipped to the
// left at the window edge works the same as one on the right.

/** Menu rows are 26px (DESIGN.md); a panel also carries 4px padding and a 1px border on each side. */
export const MENU_ROW_HEIGHT = 26
const MENU_PANEL_CHROME = 10
/** About twelve rows, with half of the next row showing so the scroll reads at a glance. */
export const MENU_VISIBLE_ROWS = 12.5
/** Context menus list what one item can do, so they may run a little taller. */
export const CONTEXT_MENU_VISIBLE_ROWS = 16.5

/**
 * The tallest a menu panel may grow before its rows scroll: the row cap, and never past the window less the
 * layer's 8px snap margin on each side. A short window shrinks the cap instead of pushing rows off screen.
 */
export function menuPanelMaxHeight(windowHeight: number | undefined, rows = MENU_VISIBLE_ROWS): number {
  return clampMenuPanelHeight(rows * MENU_ROW_HEIGHT + MENU_PANEL_CHROME, windowHeight)
}

/** A panel cap an owner chose itself, still kept inside the window. */
export function clampMenuPanelHeight(height: number, windowHeight: number | undefined): number {
  if (!windowHeight || !Number.isFinite(windowHeight)) return height
  return Math.max(MENU_ROW_HEIGHT + MENU_PANEL_CHROME, Math.min(height, windowHeight - 16))
}
export interface Point { x: number; y: number }
export interface Box { x: number; y: number; width: number; height: number }

export function containsPoint(box: Box | null | undefined, point: Point, slop = 0): boolean {
  return !!box && point.x >= box.x - slop && point.x <= box.x + box.width + slop && point.y >= box.y - slop && point.y <= box.y + box.height + slop
}

/**
 * Base UI's `safePolygon` as a triangle: the pointer may cross the trigger's siblings on its way to the open submenu
 * as long as it stays inside the triangle from where it left the trigger to the submenu's near edge (its top and
 * bottom corners, with a few px of slack). Inside the submenu itself is always safe.
 */
export function submenuCorridor(origin: Point | null, panel: Box | null | undefined, point: Point): boolean {
  if (!panel) return false
  if (containsPoint(panel, point, 1)) return true
  if (!origin) return false
  const edge = panel.x >= origin.x ? panel.x : panel.x + panel.width
  const progress = (point.x - origin.x) / (edge - origin.x)
  if (!Number.isFinite(progress) || progress < 0 || progress > 1) return false
  const top = origin.y + (panel.y - 5 - origin.y) * progress
  const bottom = origin.y + (panel.y + panel.height + 5 - origin.y) * progress
  return point.y >= Math.min(top, bottom) - 2 && point.y <= Math.max(top, bottom) + 2
}

/**
 * A submenu opens to the right of its trigger row, and the layer keeps it inside the window. When there is no room it
 * is pushed back over the trigger's own menu; that popup (`popup`, painted) then starts left of the row's right edge
 * and the submenu opens on the left instead.
 */
export function submenuOverlapsParent(popup: Box | null | undefined, row: Box | null | undefined): boolean {
  return !!popup && !!row && popup.x < row.x + row.width - 1
}
