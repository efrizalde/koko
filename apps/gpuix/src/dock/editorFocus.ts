// Whether a file editor (or its find field) holds keyboard focus. Its own ⌘F, ⌘G and ⌘S win then: thread find stands down
// (`find/keys.ts`), as it does for a focused terminal (`terminal/focus.ts`).
let focused = 0

/** An editor gained (`true`) or lost (`false`) focus. Callers pair them. */
export function noteEditorFocus(gained: boolean) {
  focused = Math.max(0, focused + (gained ? 1 : -1))
}

export const editorHasFocus = () => focused > 0
