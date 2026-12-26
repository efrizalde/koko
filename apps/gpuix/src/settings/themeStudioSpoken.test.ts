import { expect, test } from 'bun:test'
import { themeStudioSpoken } from './themeStudioSpoken.ts'

test('theme studio failure speaks word for word, detected line next, silence otherwise', () => {
  expect(themeStudioSpoken('')).toBe('')
  expect(themeStudioSpoken('  ')).toBe('')
  expect(themeStudioSpoken('Give your theme a name first.')).toBe('Give your theme a name first.')
  expect(themeStudioSpoken('Could not save the theme file')).toBe('Could not save the theme file.')
  expect(themeStudioSpoken('', 'Detected VSCODE dark theme with background'))
    .toBe('Detected VSCODE dark theme with background.')
  expect(themeStudioSpoken('Could not read the selected file.', 'Detected ZED light theme'))
    .toBe('Could not read the selected file.')
})
