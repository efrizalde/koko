// Whether any editable field holds keyboard focus: the stray-typing guard
// (#255) stands down while one does, the way window shortcuts stand down for
// a focused terminal (`terminal/focus.ts`) and file editor
// (`dock/editorFocus.ts`). Every text input notes its focus here: the kit
// fields (`kit/Field.tsx`, `kit/TextArea.tsx`, `kit/Combobox.tsx`), the
// decorated editor (`native/decorated-input.tsx`, the composer included) and
// the raw inputs that stand alone (renames, card fields, task fields).
import { useCallback, useEffect, useRef } from 'react'

let focused = 0

/** An editable field gained (`true`) or lost (`false`) focus. Callers pair them. */
export function noteEditableFocus(gained: boolean) {
  focused = Math.max(0, focused + (gained ? 1 : -1))
}

export const editableHasFocus = () => focused > 0

// Focus events reach JS a beat after the native focus move, so a keystroke
// dispatched in the same tick as a programmatic focus (find opening, a card
// taking focus) can arrive before the counter above hears about it. The
// registry below closes that gap: every keyboard-owning element (editables,
// request-card roots, the file editor) registers its native id while mounted,
// and the guard checks the renderer's focused id against it synchronously.
const keyboardOwners = new Set<number>()

export function noteKeyboardOwnerElement(id: number | null | undefined, mounted: boolean) {
  if (id == null) return
  if (mounted) keyboardOwners.add(id)
  else keyboardOwners.delete(id)
}

export const keyboardOwnerFocused = (id: number | null | undefined): boolean => id != null && keyboardOwners.has(id)

/** Ref callback registering the element as a keyboard owner while it is mounted. */
export function useKeyboardOwnerRef<T extends { id: number }>() {
  const last = useRef<number | null>(null)
  return useCallback((el: T | null) => {
    if (last.current != null) keyboardOwners.delete(last.current)
    last.current = el?.id ?? null
    if (last.current != null) keyboardOwners.add(last.current)
  }, [])
}

/**
 * Focus handlers for one editable field: notes the gain and the loss exactly
 * once each, including the loss an unmount would otherwise skip (a field
 * removed while focused reports no blur).
 */
export function useEditableFocusNote() {
  const noted = useRef(false)
  useEffect(() => () => {
    if (noted.current) {
      noted.current = false
      noteEditableFocus(false)
    }
  }, [])
  return {
    onFocus: () => {
      if (!noted.current) {
        noted.current = true
        noteEditableFocus(true)
      }
    },
    onBlur: () => {
      if (noted.current) {
        noted.current = false
        noteEditableFocus(false)
      }
    },
  }
}
