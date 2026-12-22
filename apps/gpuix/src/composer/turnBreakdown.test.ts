import { expect, test } from 'bun:test'
import { turnBreakdown } from './turnBreakdown.ts'

test('cache hits use the provider’s input accounting', () => {
  const usage = { input_tokens: 40, output_tokens: 3, cache_read_tokens: 32, cache_write_tokens: 2 }
  const totals = { input: 40, output: 3, read: 32, write: 2, fresh: 6, hit: 80 }
  expect(turnBreakdown('codex', usage)).toEqual(totals)
  expect(turnBreakdown('grok-build', usage)).toEqual(totals)
  expect(turnBreakdown('cursor', usage)).toEqual(totals)
  expect(turnBreakdown('claude-code', { ...usage, input_tokens: 6 })).toEqual(totals)
})

test('a turn with no input has no cache ratio', () => {
  expect(turnBreakdown('codex', { input_tokens: 0, output_tokens: 4, cache_read_tokens: 0, cache_write_tokens: 0 }).hit).toBeNull()
})
