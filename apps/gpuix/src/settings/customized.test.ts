import { expect, test } from 'bun:test'
import { customizedProp, isCustomizedValue } from './customized.ts'

test('primitives, null and undefined compare against the default', () => {
  expect(isCustomizedValue(true, true)).toBe(false)
  expect(isCustomizedValue(false, true)).toBe(true)
  expect(isCustomizedValue(null, null)).toBe(false)
  expect(isCustomizedValue('acp', null)).toBe(true)
  expect(isCustomizedValue(undefined, true)).toBe(true)
})
test('arrays and records compare by content, not identity', () => {
  expect(isCustomizedValue(['a'], ['a'])).toBe(false)
  expect(isCustomizedValue(['a', 'b'], ['a'])).toBe(true)
  expect(isCustomizedValue({ layout: 'unified' }, { layout: 'unified' })).toBe(false)
  expect(isCustomizedValue({ layout: 'split' }, { layout: 'unified' })).toBe(true)
  expect(isCustomizedValue([], {})).toBe(true)
  expect(isCustomizedValue(['a'], { 0: 'a' })).toBe(true)
  expect(isCustomizedValue({ 0: 'a' }, ['a'])).toBe(true)
})
test('the prop names customization and restores the default', () => {
  const restored: boolean[] = []
  expect(customizedProp(true, true, (value) => restored.push(value)).customized).toBe(false)
  const prop = customizedProp(false, true, (value) => restored.push(value), true)
  expect(prop.customized).toBe(true)
  expect(prop.disabled).toBe(true)
  prop.onRestore()
  expect(restored).toEqual([true])
})
