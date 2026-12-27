import { expect, test } from 'bun:test'
import { appearanceErrorSpoken } from './appearanceErrorSpoken.ts'

test('appearance error speaks word for word, no error stays silent', () => {
  expect(appearanceErrorSpoken('')).toBe('')
  expect(appearanceErrorSpoken('  ')).toBe('')
  expect(appearanceErrorSpoken('Could not save the appearance. The file is read only.'))
    .toBe('Could not save the appearance. The file is read only.')
  expect(appearanceErrorSpoken('Could not save the appearance'))
    .toBe('Could not save the appearance.')
})
