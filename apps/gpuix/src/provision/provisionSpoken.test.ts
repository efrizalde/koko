import { describe, expect, test } from 'bun:test'
import { provisionSpoken } from './provisionSpoken.ts'

describe('provisionSpoken', () => {
  test('speaks asking, adding, running, and done, stays silent idle and failed', () => {
    expect(provisionSpoken({ asking: null, adding: null, status: null })).toBe('')
    expect(provisionSpoken({ asking: 'os-kdi', adding: null, status: null })).toBe('Asking os-kdi where it keeps projects.')
    expect(provisionSpoken({ asking: 'os-kdi', adding: { project: 'koko', target: 'os-kdi' }, status: null })).toBe('Adding koko to os-kdi.')
    const status = { project: 'koko', target: 'os-kdi', doneText: 'Added to os-kdi · 2 env files copied' }
    expect(provisionSpoken({ asking: null, adding: null, status: { ...status, phase: 'sending' } })).toBe('Adding koko to os-kdi.')
    expect(provisionSpoken({ asking: null, adding: null, status: { ...status, phase: 'done' } })).toBe('Added to os-kdi · 2 env files copied.')
    expect(provisionSpoken({ asking: null, adding: null, status: { ...status, phase: 'failed' } })).toBe('')
    expect(provisionSpoken({ asking: null, adding: null, status: { ...status, phase: 'cancelled' } })).toBe('')
  })
})
