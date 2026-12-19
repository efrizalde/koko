// The selection store (#290): mouse-up recording per pane and role, and the
// right-click menu's mouse-down capture that preserves the user's selection.
import { expect, test } from 'bun:test'
import {
  clearQuoteSelection,
  closeMessageMenu,
  getMessageMenu,
  getQuoteSelection,
  messageMenuHandlers,
  noteQuoteMouseUp,
} from './quoteSelection.ts'

const renderer = (text: string | null) => ({ getSelectedText: () => text })

test('a selection in a user message records pane, role, and place', () => {
  noteQuoteMouseUp(renderer('use the warm cache'), { x: 10, y: 20, button: 0 }, { paneId: 'main', threadId: 't1' as never, seq: 3, role: 'user' })
  expect(getQuoteSelection()).toEqual({ paneId: 'main', threadId: 't1' as never, seq: 3, role: 'user', text: 'use the warm cache', x: 10, y: 20 })
  clearQuoteSelection()
  expect(getQuoteSelection()).toBeNull()
})

test('a right-button mouse-up and an empty selection raise nothing', () => {
  noteQuoteMouseUp(renderer('words'), { button: 2 }, { paneId: 'main', threadId: 't1' as never, seq: 3, role: 'assistant' })
  expect(getQuoteSelection()).toBeNull()
  noteQuoteMouseUp(renderer('   '), { button: 0 }, { paneId: 'main', threadId: 't1' as never, seq: 3, role: 'assistant' })
  expect(getQuoteSelection()).toBeNull()
})

test('the message menu keeps the selection captured on mouse-down', () => {
  let native: string | null = 'the warm cache'
  const host = { getSelectedText: () => native }
  const handlers = messageMenuHandlers(host, { paneId: 'side', threadId: 't2' as never, seq: 7, role: 'assistant', sourceText: 'the whole reply' })
  handlers.onMouseDown({ button: 2, isRightClick: true })
  // The platform replaces the selection with the word under the pointer.
  native = 'warm'
  handlers.onAuxClick({ button: 2, isRightClick: true, x: 5, y: 6 })
  expect(getMessageMenu()).toEqual({
    paneId: 'side', threadId: 't2' as never, seq: 7, role: 'assistant',
    sourceText: 'the whole reply', selection: 'the warm cache', x: 5, y: 6,
  })
  closeMessageMenu()
  expect(getMessageMenu()).toBeNull()
})

test('with nothing selected the menu carries no selection, so Copy takes the source', () => {
  const handlers = messageMenuHandlers(renderer(null), { paneId: 'main', threadId: 't1' as never, seq: 1, role: 'user', sourceText: 'my prompt' })
  handlers.onMouseDown({ button: 2 })
  handlers.onAuxClick({ button: 2, x: 0, y: 0 })
  expect(getMessageMenu()?.selection).toBeNull()
  expect(getMessageMenu()?.sourceText).toBe('my prompt')
  closeMessageMenu()
})

test('a left click never opens the message menu', () => {
  const handlers = messageMenuHandlers(renderer('words'), { paneId: 'main', threadId: 't1' as never, seq: 1, role: 'user', sourceText: 'my prompt' })
  handlers.onMouseDown({ button: 0 })
  handlers.onAuxClick({ button: 0, x: 0, y: 0 })
  expect(getMessageMenu()).toBeNull()
})

test('a selection inside a callout records its marked copy form, quoting keeps the words', () => {
  const sourceText = '> [!WARNING]\n> - Warm the cache\n> - Ship it'
  noteQuoteMouseUp(renderer('- Warm the cache\n- Ship it'), { x: 1, y: 2, button: 0 },
    { paneId: 'main', threadId: 't1' as never, seq: 3, role: 'assistant', sourceText })
  expect(getQuoteSelection()?.text).toBe('- Warm the cache\n- Ship it')
  expect(getQuoteSelection()?.copyText).toBe(sourceText)
  clearQuoteSelection()
})
