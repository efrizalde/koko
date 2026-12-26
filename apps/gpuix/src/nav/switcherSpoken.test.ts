import { describe, expect, test } from 'bun:test'
import { switcherSpoken } from './switcherSpoken.ts'

describe('switcherSpoken', () => {
  test('names the highlighted row with its place and meta', () => {
    expect(switcherSpoken({ position: 2, total: 5, title: 'Fix the parser', meta: 'Working · koko', current: false }))
      .toBe('2 of 5. Fix the parser, Working · koko.')
    expect(switcherSpoken({ position: 1, total: 1, title: 'Untitled', meta: '', current: false }))
      .toBe('1 of 1. Untitled.')
  })

  test('names the current thread when the highlight rests on it', () => {
    expect(switcherSpoken({ position: 1, total: 3, title: 'Release notes', meta: 'Idle · koko', current: true }))
      .toBe('1 of 3. Release notes, Idle · koko, current thread.')
  })

  test('stays silent with no rows or a place outside the list', () => {
    expect(switcherSpoken({ position: 0, total: 0, title: '', meta: '', current: false })).toBe('')
    expect(switcherSpoken({ position: 4, total: 3, title: 'Gone', meta: '', current: false })).toBe('')
  })
})
