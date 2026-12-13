import { describe, expect, test } from 'bun:test'
import { editableHasFocus, keyboardOwnerFocused, noteEditableFocus, noteKeyboardOwnerElement } from './editableFocus.ts'

describe('editable focus counter', () => {
  test('pairs gains and losses, never below zero', () => {
    expect(editableHasFocus()).toBe(false)
    noteEditableFocus(true)
    noteEditableFocus(true)
    expect(editableHasFocus()).toBe(true)
    noteEditableFocus(false)
    expect(editableHasFocus()).toBe(true)
    noteEditableFocus(false)
    noteEditableFocus(false)
    expect(editableHasFocus()).toBe(false)
  })
})

describe('keyboard owner registry', () => {
  test('a mounted owner is recognized by its native id; unmount forgets it', () => {
    expect(keyboardOwnerFocused(-41)).toBe(false)
    noteKeyboardOwnerElement(-41, true)
    expect(keyboardOwnerFocused(-41)).toBe(true)
    expect(keyboardOwnerFocused(-42)).toBe(false)
    noteKeyboardOwnerElement(-41, false)
    expect(keyboardOwnerFocused(-41)).toBe(false)
  })

  test('missing ids never match', () => {
    expect(keyboardOwnerFocused(null)).toBe(false)
    expect(keyboardOwnerFocused(undefined)).toBe(false)
    noteKeyboardOwnerElement(null, true)
    noteKeyboardOwnerElement(undefined, true)
    expect(keyboardOwnerFocused(null)).toBe(false)
  })
})
