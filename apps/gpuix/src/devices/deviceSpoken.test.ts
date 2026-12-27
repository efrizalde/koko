import { expect, test } from 'bun:test'
import { deviceSpoken, NO_DEVICES } from './deviceSpoken.ts'

test('silent before any search, busy stands in for a stale count', () => {
  expect(deviceSpoken({ busy: '', count: null })).toBe('')
  expect(deviceSpoken({ busy: 'Looking for devices…', count: null })).toBe('Looking for devices.')
  expect(deviceSpoken({ busy: 'Looking for devices…', count: 3 })).toBe('Looking for devices.')
  expect(deviceSpoken({ busy: 'Opening Pixel…', count: 3 })).toBe('Opening Pixel.')
})

test('settled count singular and plural, empty line shared', () => {
  expect(deviceSpoken({ busy: '', count: 1 })).toBe('1 device found.')
  expect(deviceSpoken({ busy: '', count: 3 })).toBe('3 devices found.')
  expect(deviceSpoken({ busy: '', count: 0 })).toBe(NO_DEVICES)
})
