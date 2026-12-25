// Right-click edit menu for kit text fields (#177). Actions run through the
// native input edit path, so onChange, validation, and undo behave as typed.
import { useGpuix } from '@gpuix/react'
import { useRef, useState, type ReactNode } from 'react'
import { nativeCapabilities } from '../native/api.ts'
import { ContextMenu, MenuItem } from '../nav/overlay.tsx'
import { readClipboardText, writeClipboardText } from '../platform/os.ts'
import { claimEditClick, editReplacement, editRows, editValue, selectedText, type EditAction, type EditMenuState } from './editMenuModel.ts'

// Attach onAuxClick to a wrapper around the field, not the raw input: the
// native input does not receive aux clicks, the wrapper does (kit Field does
// the same). A container menu behind the field must also yield while the
// field is open, since aux click propagation is not stopped.
export function useEditMenu(opts: {
  /** A getter for ref-held values (secret fields), read at click time. */
  value: string | (() => string)
  disabled?: boolean
  secure?: boolean
  testId?: string
  elementId: () => number | null
  focus: () => void
}): { onAuxClick: (e: { isRightClick?: boolean; button?: number; x?: number; y?: number; stopPropagation?: () => void }) => void; menu: ReactNode; isOpen: () => boolean } {
  const { renderer } = useGpuix()
  const [at, setAt] = useState<{ x: number; y: number } | null>(null)
  const openRef = useRef(false)
  const [state, setState] = useState<EditMenuState>({ value: '', start: 0, end: 0 })
  const caps = () => { try { return renderer ? nativeCapabilities(renderer) : null } catch { return null } }
  const onAuxClick = (e: { isRightClick?: boolean; button?: number; x?: number; y?: number; stopPropagation?: () => void }) => {
    // The innermost editable target wins over a container menu behind the field.
    if (!claimEditClick(e)) return
    openRef.current = true
    const id = opts.elementId()
    let start = 0, end = 0
    try { const sel = id != null ? caps()?.getInputSelection(id) : null; if (sel) { start = Math.min(sel.start, sel.end); end = Math.max(sel.start, sel.end) } } catch { /* no selection known */ }
    setState({ value: editValue(opts.value), start, end, disabled: opts.disabled, secure: opts.secure })
    setAt({ x: e.x ?? 0, y: e.y ?? 0 })
    void readClipboardText().then(text => setState(s => ({ ...s, clipboardHasText: text.length > 0 }))).catch(() => setState(s => ({ ...s, clipboardHasText: false })))
  }
  const act = (action: EditAction) => {
    openRef.current = false
    setAt(null)
    const id = opts.elementId()
    const api = caps()
    if (action === 'copy') opts.focus()
    if (action === 'copy' || action === 'cut') {
      const text = selectedText(state)
      if (text) void writeClipboardText(text).catch(() => {})
    }
    if (action === 'select-all') {
      opts.focus()
      try { if (id != null) api?.setInputSelection(id, 0, state.value.length, false) } catch { /* field unmounted */ }
      return
    }
    if (action === 'paste') {
      void readClipboardText().then(text => {
        const edit = editReplacement(state, 'paste', text)
        if (edit && id != null) { opts.focus(); try { api?.editInput(id, { ...edit, expectedValue: state.value }) } catch { /* stale value */ } }
      }).catch(() => {})
      return
    }
    const edit = editReplacement(state, action)
    if (edit && id != null) { opts.focus(); try { api?.editInput(id, { ...edit, expectedValue: state.value }) } catch { /* stale value */ } }
  }
  const menu = at ? (
    <ContextMenu at={at} priority={9} width={192} testId={opts.testId ? `${opts.testId}-edit-menu` : 'field-edit-menu'} onClose={() => { openRef.current = false; setAt(null) }}>
      {editRows(state).map(row => (
        <MenuItem key={row.action} id={row.action} label={row.label} shortcut={row.shortcut} disabled={row.disabled}
          testId={opts.testId ? `${opts.testId}-edit-${row.action}` : undefined} onSelect={() => act(row.action)} />
      ))}
    </ContextMenu>
  ) : null
  return { onAuxClick, menu, isOpen: () => openRef.current }
}
