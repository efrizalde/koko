import { expect, test } from 'bun:test'
import { recapSpoken } from './recapSpoken.ts'

const META = 'Generated Oct 18 · 4:02 PM · through turn 14'

test('recap speaks loading and generating, stays silent beside a failed load, then names the settled state', () => {
  expect(recapSpoken({ kind: 'loading' }, null, false)).toBe('Loading recap.')
  expect(recapSpoken({ kind: 'unavailable' }, null, false)).toBe('')
  expect(recapSpoken({ kind: 'empty', generating: true }, null, false)).toBe('Generating recap.')
  expect(recapSpoken({ kind: 'ready', generating: true, error: 'Old failure' }, META, true)).toBe('Generating recap.')
  expect(recapSpoken({ kind: 'empty', error: 'The model refused.' }, null, false)).toBe('The model refused.')
  expect(recapSpoken({ kind: 'ready', error: 'The model refused.' }, META, true)).toBe('The model refused.')
  expect(recapSpoken({ kind: 'empty' }, null, false)).toBe('No recap yet.')
  expect(recapSpoken({ kind: 'ready' }, META, false)).toBe(`Recap ready. ${META}.`)
  expect(recapSpoken({ kind: 'ready' }, META, true)).toBe(`Recap ready. ${META}. Stale. Newer turns exist.`)
  expect(recapSpoken({ kind: 'ready' }, null, false)).toBe('Recap ready.')
})
