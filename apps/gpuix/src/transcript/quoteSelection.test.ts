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

test('a double click inside inline code selects and records the whole snippet', () => {
  const sourceText = 'Run `git commit --amend` first.'
  const run = 'Run git commit --amend first.'
  const set: unknown[] = []
  const host = {
    getSelectedText: () => 'commit',
    getTextSelection: () => [{ elementId: 9, sub: 2, start: 8, end: 14, text: run }],
    setTextSelection: (...args: unknown[]) => { set.push(args) },
  }
  const source = { paneId: 'main', threadId: 't1' as never, seq: 4, role: 'assistant' as const, sourceText }
  messageMenuHandlers(host, source).onMouseDown({ button: 0, x: 30, y: 40, clickCount: 2 })
  noteQuoteMouseUp(host, { x: 31, y: 40, button: 0 }, source)
  expect(set).toEqual([[9, 2, 4, 22]])
  expect(getQuoteSelection()?.text).toBe('git commit --amend')
  clearQuoteSelection()
})

test('a double click on prose and a drag out of code keep their selection', () => {
  const sourceText = 'Run the tests, then `git status` to check.'
  const run = 'Run the tests, then git status to check.'
  let word = 'tests'
  let start = 8
  const set: unknown[] = []
  const host = {
    getSelectedText: () => word,
    getTextSelection: () => [{ elementId: 9, sub: 0, start, end: start + word.length, text: run }],
    setTextSelection: (...args: unknown[]) => { set.push(args) },
  }
  const source = { paneId: 'main', threadId: 't1' as never, seq: 5, role: 'assistant' as const, sourceText }
  messageMenuHandlers(host, source).onMouseDown({ button: 0, x: 10, y: 10, clickCount: 2 })
  noteQuoteMouseUp(host, { x: 10, y: 10, button: 0 }, source)
  expect(set).toEqual([])
  expect(getQuoteSelection()?.text).toBe('tests')
  clearQuoteSelection()
  // The press doubles, then drags away: the dragged word stays as dragged.
  word = 'status'
  start = run.indexOf('status')
  messageMenuHandlers(host, source).onMouseDown({ button: 0, x: 10, y: 10, clickCount: 2 })
  noteQuoteMouseUp(host, { x: 90, y: 10, button: 0 }, source)
  expect(set).toEqual([])
  expect(getQuoteSelection()?.text).toBe('status')
  clearQuoteSelection()
})

test('a plain click never expands, even inside inline code', () => {
  const sourceText = 'Run `git status` now.'
  const set: unknown[] = []
  const host = {
    getSelectedText: () => 'status',
    getTextSelection: () => [{ elementId: 9, sub: 0, start: 8, end: 14, text: 'Run git status now.' }],
    setTextSelection: (...args: unknown[]) => { set.push(args) },
  }
  const source = { paneId: 'main', threadId: 't1' as never, seq: 6, role: 'assistant' as const, sourceText }
  messageMenuHandlers(host, source).onMouseDown({ button: 0, x: 10, y: 10, clickCount: 1 })
  noteQuoteMouseUp(host, { x: 10, y: 10, button: 0 }, source)
  expect(set).toEqual([])
  expect(getQuoteSelection()?.text).toBe('status')
  clearQuoteSelection()
})

test('a selection inside a code block records its language for Save to note', () => {
  const sourceText = '```ts\nconst warm = true\n```'
  noteQuoteMouseUp(renderer('const warm = true'), { x: 1, y: 2, button: 0 },
    { paneId: 'main', threadId: 't1' as never, seq: 3, role: 'assistant', sourceText })
  expect(getQuoteSelection()?.codeLanguage).toBe('ts')
  clearQuoteSelection()
})
