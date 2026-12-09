import { describe, expect, test } from 'bun:test'
import { cursorHome, focusableRowKeys, stepCursor } from './cursor.ts'
import type { Row } from './model.ts'

const row = (kind: Row['kind'], key: string) => ({ kind, key }) as Row

describe('focusableRowKeys', () => {
  test('keeps actionable rows in order and passes over labels and empty states', () => {
    const rows = [row('label', 'l1'), row('project', 'p1'), row('thread', 't1'), row('child', 'c1'), row('more', 'm1'), row('older', 'o1'), row('archived', 'a1'), row('no-threads', 'n1'), row('message', 'x1')]
    expect(focusableRowKeys(rows)).toEqual(['p1', 't1', 'c1', 'm1', 'o1', 'a1'])
  })
})

describe('stepCursor', () => {
  const keys = ['p1', 't1', 't2', 'p2']
  test('moves one stop and clamps at the ends', () => {
    expect(stepCursor(keys, 'p1', 1)).toBe('t1')
    expect(stepCursor(keys, 'p2', 1)).toBe('p2')
    expect(stepCursor(keys, 'p1', -1)).toBe('p1')
    expect(stepCursor(keys, 't2', -1)).toBe('t1')
  })

  test('an unset or vanished cursor starts at an end', () => {
    expect(stepCursor(keys, null, 1)).toBe('p1')
    expect(stepCursor(keys, null, -1)).toBe('p2')
    expect(stepCursor(keys, 'gone', 1)).toBe('p1')
    expect(stepCursor([], 'p1', 1)).toBeNull()
  })
})

describe('cursorHome', () => {
  const keys = ['p1', 't1', 't2']
  test('the cursor row wins, then the open thread, then the first stop', () => {
    expect(cursorHome(keys, 't2', 't1')).toBe('t2')
    expect(cursorHome(keys, 'gone', 't1')).toBe('t1')
    expect(cursorHome(keys, null, null)).toBe('p1')
    expect(cursorHome([], null, null)).toBeNull()
  })
})
