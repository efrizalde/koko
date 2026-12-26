import { expect, test } from 'bun:test'
import { themePickerSpoken } from './themePickerSpoken.ts'

const emptyText = 'No custom themes for this mode yet. Create one or import a theme file.'

test('theme picker spoken line', () => {
  expect(themePickerSpoken({ category: 'all', variant: 'dark', count: 40, emptyText })).toBe('')
  expect(themePickerSpoken({ category: 'editor', variant: 'dark', count: 12, emptyText })).toBe('12 dark themes.')
  expect(themePickerSpoken({ category: 'custom', variant: 'light', count: 1, emptyText })).toBe('1 light theme.')
  expect(themePickerSpoken({ category: 'custom', variant: 'dark', count: 0, emptyText })).toBe(emptyText)
})
