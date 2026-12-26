import { expect, test } from 'bun:test'
import { shareImageSpoken } from './shareImageSpoken.ts'

test('share image dialog speaks preparing, failure, ready pages, copied, and saving', () => {
  expect(shareImageSpoken({ state: 'preparing' })).toBe('Preparing image.')
  expect(shareImageSpoken({ state: 'failed', error: 'Could not render the message' })).toBe('Could not render the message.')
  expect(shareImageSpoken({ state: 'failed', error: 'Could not render the message.' })).toBe('Could not render the message.')
  expect(shareImageSpoken({ state: 'ready', pages: 1, page: 1 })).toBe('Image ready.')
  expect(shareImageSpoken({ state: 'ready', pages: 3, page: 2 })).toBe('Image ready. 3 pages. Page 2 of 3 shown.')
  expect(shareImageSpoken({ state: 'copied', pages: 1, page: 1 })).toBe('Image copied.')
  expect(shareImageSpoken({ state: 'copied', pages: 3, page: 2 })).toBe('Page 2 of 3 copied.')
  expect(shareImageSpoken({ state: 'saving', pages: 1 })).toBe('Saving image.')
  expect(shareImageSpoken({ state: 'saving', pages: 3 })).toBe('Saving 3 images.')
})
