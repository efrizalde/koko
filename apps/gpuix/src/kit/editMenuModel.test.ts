import { describe, expect, test } from 'bun:test'
import { claimEditClick, editReplacement, editRows, editValue, selectedText } from './editMenuModel.ts'

const rows = (s: Parameters<typeof editRows>[0]) => Object.fromEntries(editRows(s).map(r => [r.action, r.disabled]))

describe('edit menu', () => {
  test('rows reflect selection, clipboard, and lock state', () => {
    expect(rows({ value: 'hello', start: 1, end: 4, clipboardHasText: true }))
      .toEqual({ cut: false, copy: false, paste: false, 'select-all': false })
    expect(rows({ value: 'hello', start: 2, end: 2, clipboardHasText: false }))
      .toEqual({ cut: true, copy: true, paste: true, 'select-all': false })
    expect(rows({ value: '', start: 0, end: 0 })).toMatchObject({ 'select-all': true })
    expect(rows({ value: 'hello', start: 0, end: 5, disabled: true }))
      .toEqual({ cut: true, copy: false, paste: true, 'select-all': false })
  })
  test('secure fields never cut or copy', () => {
    const state = { value: 'secret', start: 0, end: 6, secure: true }
    expect(rows(state)).toMatchObject({ cut: true, copy: true })
    expect(selectedText(state)).toBe('')
    expect(editReplacement(state, 'cut')).toBeNull()
  })
  test('a field right-click is claimed, other clicks reach the container', () => {
    let stopped = 0
    const stopPropagation = () => { stopped += 1 }
    expect(claimEditClick({ button: 2, stopPropagation })).toBe(true)
    expect(claimEditClick({ isRightClick: true, stopPropagation })).toBe(true)
    expect(stopped).toBe(2)
    expect(claimEditClick({ button: 0, stopPropagation })).toBe(false)
    expect(stopped).toBe(2)
  })
  test('a ref-held value is read fresh, a plain value as itself', () => {
    let current = 'first'
    const read = () => editValue(() => current)
    expect(read()).toBe('first')
    current = 'typed since render'
    expect(read()).toBe('typed since render')
    expect(editValue('plain')).toBe('plain')
  })
  test('cut and paste replace exactly the selection', () => {
    const state = { value: 'hello world', start: 6, end: 11 }
    expect(editReplacement(state, 'cut')).toEqual({ start: 6, end: 11, text: '' })
    expect(editReplacement(state, 'paste', 'there')).toEqual({ start: 6, end: 11, text: 'there' })
    expect(editReplacement(state, 'paste', '')).toBeNull()
    expect(editReplacement(state, 'copy')).toBeNull()
  })
})
