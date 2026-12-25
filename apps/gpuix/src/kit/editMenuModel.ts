// Edit menu rows for a text field (#177): which actions are offered, and the
// text each one produces. Pure, so the rules are tested alone.
export type EditAction = 'cut' | 'copy' | 'paste' | 'select-all'
export interface EditMenuState {
  value: string
  start: number
  end: number
  disabled?: boolean
  secure?: boolean
  clipboardHasText?: boolean
}
export interface EditRow { action: EditAction; label: string; shortcut: string; disabled: boolean }

export function editRows(state: EditMenuState): EditRow[] {
  const selected = state.end > state.start
  const locked = !!state.disabled
  return [
    { action: 'cut', label: 'Cut', shortcut: '⌘X', disabled: locked || !selected || !!state.secure },
    { action: 'copy', label: 'Copy', shortcut: '⌘C', disabled: !selected || !!state.secure },
    { action: 'paste', label: 'Paste', shortcut: '⌘V', disabled: locked || state.clipboardHasText === false },
    { action: 'select-all', label: 'Select All', shortcut: '⌘A', disabled: state.value.length === 0 },
  ]
}

/** The replacement an action makes, or null when it only copies or selects. */
export function editReplacement(state: EditMenuState, action: EditAction, clipboard = ''): { start: number; end: number; text: string } | null {
  const start = Math.max(0, Math.min(state.start, state.value.length))
  const end = Math.max(start, Math.min(state.end, state.value.length))
  if (action === 'cut' && end > start && !state.secure && !state.disabled) return { start, end, text: '' }
  if (action === 'paste' && clipboard && !state.disabled) return { start, end, text: clipboard }
  return null
}
/** A right-click inside a field belongs to the field, not to a container menu behind it. */
export function claimEditClick(e: { isRightClick?: boolean; button?: number; stopPropagation?: () => void }): boolean {
  if (!e.isRightClick && e.button !== 2) return false
  e.stopPropagation?.()
  return true
}
export const selectedText = (state: EditMenuState) => state.secure ? '' : state.value.slice(state.start, state.end)
/** A ref-held value (a secret field) is read at click time, not render time. */
export const editValue = (value: string | (() => string)) => typeof value === 'function' ? value() : value
