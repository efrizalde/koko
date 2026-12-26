import { expect, test } from 'bun:test'
import { networkCheckSpoken } from './networkCheckSpoken.ts'

test('network check spoken results', () => {
  expect(networkCheckSpoken(false, '', [])).toBe('')
  expect(networkCheckSpoken(true, 'All 2 checks passed', [])).toBe('Checking the network.')
  expect(networkCheckSpoken(false, 'All 2 checks passed', [
    { title: 'Tailscale is running', next: '', tone: 'good' },
    { title: 'Studio PC is reachable', next: '', tone: 'good' },
  ])).toBe('All 2 checks passed.')
  expect(networkCheckSpoken(false, '2 of 3 checks need a look', [
    { title: 'Studio PC: Pairing needs attention', next: 'Open Koko on Studio PC and run the check there', tone: 'bad' },
    { title: 'Tailscale is running', next: '', tone: 'good' },
    { title: 'Laptop is asleep', next: 'Wake it, then run the check again.', tone: 'warn' },
  ])).toBe('2 of 3 checks need a look. Studio PC: Pairing needs attention. Open Koko on Studio PC and run the check there. Laptop is asleep. Wake it, then run the check again.')
})
