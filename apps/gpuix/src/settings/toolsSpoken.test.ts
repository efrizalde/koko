import { describe, expect, test } from 'bun:test'
import { toolsSpoken } from './toolsSpoken.ts'

const empty = 'No servers match “zzz”.'
const state = { query: 'git', servers: 0, found: 0, hiddenAttention: 0, loading: false, failed: false, emptyText: empty }

describe('toolsSpoken', () => {
  test('browsing with no query stays silent', () => {
    expect(toolsSpoken({ ...state, query: '', servers: 4, found: 2 })).toBe('')
    expect(toolsSpoken({ ...state, query: '  ', loading: true })).toBe('')
  })

  test('a query speaks saved and found counts by section', () => {
    expect(toolsSpoken({ ...state, servers: 1 })).toBe('1 server.')
    expect(toolsSpoken({ ...state, servers: 3 })).toBe('3 servers.')
    expect(toolsSpoken({ ...state, found: 1 })).toBe('1 server found in your agents’ settings.')
    expect(toolsSpoken({ ...state, found: 2 })).toBe('2 servers found in your agents’ settings.')
    expect(toolsSpoken({ ...state, servers: 2, found: 1 })).toBe('3 servers: 2 saved, 1 found in your agents’ settings.')
  })

  test('a hidden server that needs attention is spoken with the count', () => {
    expect(toolsSpoken({ ...state, servers: 1, hiddenAttention: 1 })).toBe('1 server. 1 hidden server needs attention.')
    expect(toolsSpoken({ ...state, found: 1, hiddenAttention: 2 })).toBe('1 server found in your agents’ settings. 2 hidden servers need attention.')
  })

  test('loading speaks searching, and a failed load leaves the alert to speak', () => {
    expect(toolsSpoken({ ...state, loading: true })).toBe('Searching servers.')
    expect(toolsSpoken({ ...state, failed: true, servers: 1 })).toBe('')
  })

  test('no results speaks the visible empty line and hidden warning', () => {
    expect(toolsSpoken({ ...state, query: 'zzz' })).toBe(empty)
    expect(toolsSpoken({ ...state, query: 'zzz', hiddenAttention: 1 })).toBe(`${empty} 1 hidden server needs attention.`)
  })
})
