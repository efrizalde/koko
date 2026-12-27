import { expect, test } from 'bun:test'
import { exportThreadSpoken } from './exportThreadSpoken.ts'

test('export dialog speaks preparing, ready, and saving, and stays silent on failure', () => {
  expect(exportThreadSpoken({ state: 'preparing' })).toBe('Preparing export.')
  expect(exportThreadSpoken({ state: 'failed' })).toBe('')
  expect(exportThreadSpoken({ state: 'ready', fileName: 'thread.zip', summary: '3 transcript entries · 1.2 MB' })).toBe('Export ready. thread.zip. 3 transcript entries · 1.2 MB.')
  expect(exportThreadSpoken({ state: 'saving', fileName: 'thread.zip' })).toBe('Saving thread.zip.')
})
