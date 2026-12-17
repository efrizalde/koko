// Open-surface counters for the keyboard guards (#255, #771): while a menu or
// a dialog is open it owns the keyboard, so stray typing and a re-click of the
// open thread must not move focus to the composer. Kept in a leaf module so
// `history.ts` can read them without importing the overlay components.
let openMenus = 0
let openDialogs = 0
export const navMenuOpen = () => openMenus > 0
export const navDialogOpen = () => openDialogs > 0

/** A menu mounted; the returned cleanup notes it closing. */
export function noteMenuOpen(): () => void {
  openMenus++
  return () => { openMenus-- }
}

/** A dialog mounted; the returned cleanup notes it closing. */
export function noteDialogOpen(): () => void {
  openDialogs++
  return () => { openDialogs-- }
}
