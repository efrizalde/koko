import { expect, test } from 'bun:test'
import { addMachineCodeSpoken } from './addMachineCodeSpoken.ts'

test('add machine code spoken results', () => {
  expect(addMachineCodeSpoken(null, '', null)).toBe('')
  expect(addMachineCodeSpoken('add', '', null)).toBe('Adding the machine.')
  expect(addMachineCodeSpoken('show', '', { code: '123456', endpoints: [] })).toBe('Making a code for this machine.')
  expect(addMachineCodeSpoken(null, '', { code: '123456', endpoints: ['https://machine.ts.net'] })).toBe('Code for this machine: 123456. Address: https://machine.ts.net. The code works for ten minutes.')
  expect(addMachineCodeSpoken(null, '', { code: '123456', endpoints: [] })).toBe('Code for this machine: 123456. No reachable address yet. The code works for ten minutes.')
  expect(addMachineCodeSpoken('add', 'Could not add that machine', { code: '123456', endpoints: [] })).toBe('Could not add that machine.')
})
