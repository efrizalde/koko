import { describe, expect, test } from 'bun:test'
import { factoryResetSpoken } from './factoryResetSpoken.ts'

describe('factory reset spoken results', () => {
  const base = { running: false, phaseLabel: null, error: null }

  test('closed, confirm, and type steps stay silent', () => {
    expect(factoryResetSpoken(base)).toBe('')
    expect(factoryResetSpoken({ ...base, phaseLabel: 'Stopping Koko…' })).toBe('')
  })

  test('running speaks the phase line, or the erase line before one stands', () => {
    expect(factoryResetSpoken({ ...base, running: true })).toBe('Erasing everything and restarting Koko.')
    expect(factoryResetSpoken({ ...base, running: true, phaseLabel: 'Closing other windows…' })).toBe('Closing other windows…')
    expect(factoryResetSpoken({ ...base, running: true, phaseLabel: 'Restarting…' })).toBe('Restarting…')
  })

  test('a failure speaks word for word, ahead of any phase', () => {
    expect(factoryResetSpoken({ ...base, error: 'Reset stopped. Nothing was erased.' })).toBe('Reset stopped. Nothing was erased.')
    expect(factoryResetSpoken({ running: true, phaseLabel: 'Stopping Koko…', error: 'Could not stop the daemon' })).toBe('Could not stop the daemon.')
  })
})
