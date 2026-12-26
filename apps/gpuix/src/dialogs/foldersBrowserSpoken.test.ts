import assert from 'node:assert/strict'
import { test } from 'node:test'
import { foldersBrowserSpoken } from './foldersBrowserSpoken.ts'

test('first load stays silent beside the spinner, loading stands in for the stale listing', () => {
  assert.equal(foldersBrowserSpoken({ loading: true, failed: false, listing: null }), '')
  assert.equal(
    foldersBrowserSpoken({ loading: true, failed: false, listing: { path: '/old', count: 3, hasMore: false } }),
    'Loading folders.',
  )
})

test('settled listing names count and folder', () => {
  assert.equal(
    foldersBrowserSpoken({ loading: false, failed: false, listing: { path: '/home/me', count: 1, hasMore: false } }),
    '1 folder in /home/me.',
  )
  assert.equal(
    foldersBrowserSpoken({ loading: false, failed: false, listing: { path: '/home/me', count: 12, hasMore: false } }),
    '12 folders in /home/me.',
  )
})

test('empty and truncated listings share the visible wording', () => {
  assert.equal(
    foldersBrowserSpoken({ loading: false, failed: false, listing: { path: '/empty', count: 0, hasMore: false } }),
    'No folders here. In /empty.',
  )
  assert.equal(
    foldersBrowserSpoken({ loading: false, failed: false, listing: { path: '/', count: 1000, hasMore: true } }),
    '1000 folders in /. Showing the first 1,000 folders. Type a path to go further.',
  )
})

test('failure stays silent beside the problem alert', () => {
  assert.equal(
    foldersBrowserSpoken({ loading: false, failed: true, listing: { path: '/old', count: 3, hasMore: false } }),
    '',
  )
})
