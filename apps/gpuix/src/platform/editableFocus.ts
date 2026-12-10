// Whether any editable field holds keyboard focus: the stray-typing guard
// (#255) stands down while one does, the way window shortcuts stand down for
// a focused terminal (`terminal/focus.ts`) and file editor
// (`dock/editorFocus.ts`). Every text input notes its focus here: the kit
// fields (`kit/Field.tsx`, `kit/TextArea.tsx`, `kit/Combobox.tsx`), the
// decorated editor (`native/decorated-input.tsx`, the composer included) and
// the raw inputs that stand alone (renames, card fields, task fields).
import { useEffect, useRef } from 'react'

let focused = 0

/** An editable field gained (`true`) or lost (`false`) focus. Callers pair them. */
export function noteEditableFocus(gained: boolean) {
  focused = Math.max(0, focused + (gained ? 1 : -1))
}

export const editableHasFocus = () => focused > 0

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
