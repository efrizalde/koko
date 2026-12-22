import { describe, expect, test } from 'bun:test'
import { noteThreadRowPress, refocusTarget, takeThreadRowPress } from './openThreadFocus.ts'
import { noteTerminalFocus, noteTerminalFocused } from '../terminal/focus.ts'

describe('refocusTarget', () => {
  test('chat on top returns focus to the composer', () => {
    expect(refocusTarget({ leaves: ['main'], focusedPaneId: 'main', activeTab: { kind: 'chat' }, pressedTerminalId: null }))
      .toEqual({ kind: 'composer', paneId: 'main' })
    expect(refocusTarget({ leaves: ['main'], focusedPaneId: 'main', activeTab: null, pressedTerminalId: null }))
      .toEqual({ kind: 'composer', paneId: 'main' })
  })

  test('a terminal tab on top takes focus instead of the hidden composer', () => {
    expect(refocusTarget({ leaves: ['main'], focusedPaneId: 'main', activeTab: { kind: 'terminal', terminalId: 't1' }, pressedTerminalId: null }))
      .toEqual({ kind: 'terminal', paneId: 'main', terminalId: 't1' })
  })

  test('another document tab on top takes focus', () => {
    expect(refocusTarget({ leaves: ['main'], focusedPaneId: 'main', activeTab: { kind: 'file' }, pressedTerminalId: null }))
      .toEqual({ kind: 'document', paneId: 'main' })
  })

  test('a terminal focused before the press wins over the chat', () => {
    expect(refocusTarget({ leaves: ['main'], focusedPaneId: 'main', activeTab: { kind: 'chat' }, pressedTerminalId: 'dock-term' }))
      .toEqual({ kind: 'terminal', paneId: 'main', terminalId: 'dock-term' })
  })

  test('split panes: the pane already showing the thread takes focus', () => {
    expect(refocusTarget({ leaves: ['right'], focusedPaneId: 'left', activeTab: { kind: 'chat' }, pressedTerminalId: null }))
      .toEqual({ kind: 'composer', paneId: 'right' })
    // The same thread in two panes: the focused one keeps focus.
    expect(refocusTarget({ leaves: ['left', 'right'], focusedPaneId: 'right', activeTab: { kind: 'terminal', terminalId: 't2' }, pressedTerminalId: null }))
      .toEqual({ kind: 'terminal', paneId: 'right', terminalId: 't2' })
  })

  test('no pane showing the thread is not a re-open', () => {
    expect(refocusTarget({ leaves: [], focusedPaneId: 'main', activeTab: null, pressedTerminalId: null })).toBeNull()
  })
})

describe('thread row press capture', () => {
  test('captures a focused terminal of the pressed thread, once', () => {
    noteTerminalFocused('term-a', 'thread-a')
    noteTerminalFocus(true)
    try {
      noteThreadRowPress('thread-a')
      expect(takeThreadRowPress('thread-a')).toEqual({ terminalId: 'term-a', ordinary: true })
      expect(takeThreadRowPress('thread-a')).toBeNull()
    } finally {
      noteTerminalFocus(false)
    }
  })

  test('a terminal of another thread is not captured', () => {
    noteTerminalFocused('term-b', 'thread-b')
    noteTerminalFocus(true)
    try {
      noteThreadRowPress('thread-a')
      expect(takeThreadRowPress('thread-a')).toEqual({ terminalId: null, ordinary: true })
    } finally {
      noteTerminalFocus(false)
    }
  })

  test('no terminal focus and modifier presses are recorded as such', () => {
    noteThreadRowPress('thread-a', false)
    expect(takeThreadRowPress('thread-a')).toEqual({ terminalId: null, ordinary: false })
    noteThreadRowPress('thread-a')
    expect(takeThreadRowPress('thread-other')).toBeNull()
  })
})
