import { describe, expect, test } from 'bun:test'
import { addMachineSpoken } from './addMachineSpoken.ts'

describe('addMachineSpoken', () => {
  test('speaks SSH setup and its running step, silent idle', () => {
    expect(addMachineSpoken({ name: null, phase: 'idle' })).toBe('')
    expect(addMachineSpoken({ name: 'Dev server', phase: 'idle' })).toBe('')
    expect(addMachineSpoken({ name: 'Dev server', phase: 'ssh' })).toBe('Setting up Dev server.')
    expect(addMachineSpoken({ name: 'Dev server', phase: 'ssh', step: 'Connect over SSH' })).toBe('Setting up Dev server. Connect over SSH.')
    expect(addMachineSpoken({ name: 'Dev server', phase: 'ssh', step: 'Pair this device' })).toBe('Setting up Dev server. Pair this device.')
  })

  test('speaks connecting then waiting for approval by the pinned name', () => {
    expect(addMachineSpoken({ name: 'Fedora', phase: 'connecting' })).toBe('Connecting to Fedora.')
    expect(addMachineSpoken({ name: 'Fedora', phase: 'waiting' })).toBe('Waiting for approval on Fedora.')
  })
})
