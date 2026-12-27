import assert from 'node:assert/strict'
import { test } from 'node:test'
import { projectPickerSpoken } from './projectPickerSpoken.ts'

test('loading stays silent beside the Working row, first load and stale listing alike', () => {
  assert.equal(projectPickerSpoken({ busy: true, failed: false, listing: null }), '')
  assert.equal(
    projectPickerSpoken({ busy: true, failed: false, listing: { path: '/old', count: 3, hasMore: false } }),
    '',
  )
})

test('settled listing names subfolder count and folder', () => {
  assert.equal(
    projectPickerSpoken({ busy: false, failed: false, listing: { path: '/home/me', count: 1, hasMore: false } }),
    '1 subfolder in /home/me.',
  )
  assert.equal(
    projectPickerSpoken({ busy: false, failed: false, listing: { path: '/home/me', count: 12, hasMore: false } }),
    '12 subfolders in /home/me.',
  )
})

test('empty and truncated listings share the visible wording', () => {
  assert.equal(
    projectPickerSpoken({ busy: false, failed: false, listing: { path: '/empty', count: 0, hasMore: false } }),
    'No subfolders. Add this folder as a project, or enter another path.',
  )
  assert.equal(
    projectPickerSpoken({ busy: false, failed: false, listing: { path: '/', count: 1000, hasMore: true } }),
    '1000 subfolders in /. Showing the first 1,000 folders. Enter a path to open another folder.',
  )
})

test('failure stays silent beside the problem alert', () => {
  assert.equal(
    projectPickerSpoken({ busy: false, failed: true, listing: { path: '/old', count: 3, hasMore: false } }),
    '',
  )
  assert.equal(projectPickerSpoken({ busy: false, failed: true, listing: null }), '')
})
