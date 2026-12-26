import { expect, test } from 'bun:test'
import { sshHostSpoken } from './sshHostSpoken.ts'

test('ssh host suggestions speak only while showing', () => {
  expect(sshHostSpoken('', 0, 0)).toBe('')
  expect(sshHostSpoken('  ', 0, 0)).toBe('')
  expect(sshHostSpoken('dev', 0, 0)).toBe('')
  expect(sshHostSpoken('dev', 1, 1)).toBe('1 saved host showing matching dev.')
  expect(sshHostSpoken(' dev ', 3, 3)).toBe('3 saved hosts showing matching dev.')
  expect(sshHostSpoken('dev', 7, 4)).toBe('4 saved hosts showing matching dev. More may be available.')
})
