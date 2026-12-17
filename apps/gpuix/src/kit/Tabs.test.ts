// The close slot's one state at a time (#175): busy wins, the saved check stays clickable, dirty is unchanged.
import { expect, test } from 'bun:test'
import { tabCloseSlot } from './Tabs.tsx'

test('saving and reloading spin in place of the close button, hover or not', () => {
  expect(tabCloseSlot({ status: 'saving', dirty: true }, true, true)).toBe('saving')
  expect(tabCloseSlot({ status: 'reloading' }, false, true)).toBe('reloading')
})

test('the saved check shows briefly instead of the close button, and dirty edits take the slot back', () => {
  expect(tabCloseSlot({ status: 'saved' }, true, true)).toBe('saved')
  expect(tabCloseSlot({ status: 'saved', dirty: true }, true, false)).toBe('dirty')
})

test('without a status the slot is unchanged: hover or active closes, dirty dots, otherwise empty', () => {
  expect(tabCloseSlot({}, false, true)).toBe('close')
  expect(tabCloseSlot({}, true, false)).toBe('close')
  expect(tabCloseSlot({ dirty: true }, true, false)).toBe('dirty')
  expect(tabCloseSlot({ dirty: true }, false, true)).toBe('close')
  expect(tabCloseSlot({}, false, false)).toBeNull()
})
