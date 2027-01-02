import { describe, expect, test } from 'bun:test'
import { clearSuggestion, keyEndsSuggestion, noteInsertedSuggestion, onSuggestionChange, suggestionFor } from './suggestion.ts'

describe('inserted suggestion marker', () => {
  test('notes, replaces, and clears per terminal', () => {
    noteInsertedSuggestion('t1', 'git status')
    noteInsertedSuggestion('t2', 'ls -la')
    expect(suggestionFor('t1')).toBe('git status')
    noteInsertedSuggestion('t1', 'git diff')
    expect(suggestionFor('t1')).toBe('git diff')
    clearSuggestion('t1')
    expect(suggestionFor('t1')).toBeNull()
    expect(suggestionFor('t2')).toBe('ls -la')
    clearSuggestion('t2')
  })

  test('listeners hear notes and clears, and unsubscribing stops them', () => {
    let heard = 0
    const off = onSuggestionChange(() => { heard += 1 })
    noteInsertedSuggestion('t3', 'pwd')
    clearSuggestion('t3')
    clearSuggestion('t3')
    expect(heard).toBe(2)
    off()
    noteInsertedSuggestion('t3', 'pwd')
    expect(heard).toBe(2)
    clearSuggestion('t3')
  })
})

describe('keyEndsSuggestion', () => {
  test('caret movement keeps the marker', () => {
    for (const key of ['left', 'right', 'home', 'end', 'pageup', 'pagedown']) {
      expect(keyEndsSuggestion({ key })).toBe(false)
    }
    expect(keyEndsSuggestion({ key: 'a', modifiers: { ctrl: true } })).toBe(false)
    expect(keyEndsSuggestion({ key: 'e', modifiers: { ctrl: true } })).toBe(false)
    expect(keyEndsSuggestion({ key: 'b', modifiers: { ctrl: true } })).toBe(false)
    expect(keyEndsSuggestion({ key: 'f', modifiers: { ctrl: true } })).toBe(false)
  })

  test('editing, recalling, interrupting, and running end the marker', () => {
    for (const key of ['enter', 'backspace', 'delete', 'tab', 'up', 'down', 'x', 'b', 'f', 'space']) {
      expect(keyEndsSuggestion({ key })).toBe(true)
    }
    expect(keyEndsSuggestion({ key: 'c', modifiers: { ctrl: true } })).toBe(true)
    expect(keyEndsSuggestion({ key: 'u', modifiers: { ctrl: true } })).toBe(true)
  })
})
