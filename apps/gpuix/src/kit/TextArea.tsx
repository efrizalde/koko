// The multi-line field: padding 9 / 10, at least 76 high, growing to `maxRows`. Same states as `TextField`. Replaces the PR review
// textarea, the question card's answer field and the environment Notes textarea.
// Prose follows its own direction by default (a mostly Arabic or Hebrew value
// aligns right, fresh empty line included); mono fields stay left to right
// and a caller's own alignment still wins.
import { useGpuix, type StyleDesc, type TextareaProps } from '@gpuix/react'
import { useEffect, useRef, useState } from 'react'
import { nativeCapabilities } from '../native/api.ts'
import { useEditableFocusNote, useKeyboardOwnerRef } from '../platform/editableFocus.ts'
import { FONT_MONO, FONT_UI } from '../theme.ts'
import { Label, proseDirectionStyle, useTheme } from '../ui.tsx'
import { FieldShell, type FieldSize } from './Field.tsx'
import { useEditMenu } from './EditMenu.tsx'

export interface TextAreaProps extends Omit<TextareaProps, 'value' | 'onChange' | 'style' | 'readOnly'> {
  /** Open a long existing value at its first line without focusing the field. */
  startAtTop?: boolean
  label: string
  value: string
  onChange: (value: string) => void
  size?: FieldSize
  width?: number | `${number}%`
  invalid?: boolean
  disabled?: boolean
  style?: StyleDesc
  shell?: StyleDesc
  testId?: string
  onBlur?: () => void
  /** No box at all: the text only (a row that is itself the field, like a question's free answer). */
  bare?: boolean
}

export function TextArea({ startAtTop, label, value, onChange, size = 'md', width, invalid = false, disabled = false, bare = false, minRows = 3, maxRows = 8, style, shell, testId, onBlur, onFocus, placeholder, ...props }: TextAreaProps) {
  const t = useTheme()
  const editableFocus = useEditableFocusNote()
  const ownerRef = useKeyboardOwnerRef()
  const { renderer } = useGpuix()
  const field = useRef<number | null>(null)
  const editMenu = useEditMenu({ value, disabled, testId, elementId: () => field.current, focus: () => { if (!disabled && field.current != null) renderer?.focusElement?.(field.current) } })
  const touched = useRef(false)
  // Like ForkSheet, account for the host applying the initial value over several
  // frames. Leave the selection alone once the reader enters the field.
  useEffect(() => {
    if (!startAtTop || !renderer || !value || touched.current) return
    const first = value.codePointAt(0)! > 0xffff ? 2 : 1
    const revealStart = () => {
      if (field.current == null || touched.current) return
      try {
        const api = nativeCapabilities(renderer)
        // Setting the same selection twice won't scroll the viewport.
        api.setInputSelection(field.current, first, first, false)
        api.setInputSelection(field.current, 0, 0, false)
      } catch { /* The field may not have committed yet. */ }
    }
    revealStart()
    const retries = [50, 150, 300].map(ms => setTimeout(revealStart, ms))
    return () => retries.forEach(clearTimeout)
  }, [startAtTop, renderer, value])
  const [focused, setFocused] = useState(false)
  const fontSize = typeof style?.fontSize === 'number' ? style.fontSize : size === 'lg' ? 14 : 13
  return (
    <>
    <FieldShell size={size} focused={focused} invalid={invalid} disabled={disabled} bare={bare} multiline width={width} onAuxClick={editMenu.onAuxClick} style={bare ? { minHeight: 0, paddingTop: 0, paddingBottom: 0, ...shell } : shell}>
      {/* The theme's placeholder colour, as `TextField` paints it (the native one is a fixed grey). */}
      <div style={{ position: 'relative', display: 'flex', flexGrow: 1, flexShrink: 1, minWidth: 0 }}>
        {placeholder && !value && (
          <div testId={testId ? `${testId}-placeholder` : undefined} style={{ position: 'absolute', top: 0, left: 0, right: 0, display: 'flex', pointerEvents: 'none' }}>
            <Label color={t.textPlaceholder} size={fontSize} font={FONT_UI} truncate>{placeholder}</Label>
          </div>
        )}
        <textarea
          {...props}
          ref={el => { field.current = el?.id ?? null; ownerRef(el) }}
          testId={testId}
          tabIndex={disabled ? -1 : 0}
          aria-label={label}
          value={value}
          readOnly={disabled}
          minRows={minRows}
          maxRows={maxRows}
          onChange={(e) => onChange(e.value ?? '')}
          onFocus={(e) => { touched.current = true; editableFocus.onFocus(); setFocused(true); onFocus?.(e) }}
          onBlur={() => { editableFocus.onBlur(); setFocused(false); onBlur?.() }}
          style={{ flexGrow: 1, minWidth: 0, borderWidth: 0, fontFamily: FONT_UI, fontSize, color: disabled ? t.textTertiary : t.text, backgroundColor: 'rgba(0, 0, 0, 0)', ...(style?.fontFamily === FONT_MONO ? {} : proseDirectionStyle(value)), ...style }}
        />
      </div>
    </FieldShell>
    {editMenu.menu}
    </>
  )
}
