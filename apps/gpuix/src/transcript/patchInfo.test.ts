import { expect, test } from 'bun:test'
import { patchLines, patchOffsets, patchSummary } from './patchInfo.ts'

test('paired file headers identify the file, and only changes count', () => {
  const patch = '--- a/src/a.ts\n+++ b/src/a.ts\n@@ -3 +3 @@\n--- removed comment\n+new\n'
  expect(patchSummary(patch)).toEqual({ name: 'a.ts', directory: 'src', added: 1, removed: 1 })
  const deletion = '--- a/src/b.ts\n+++ /dev/null\n@@ -3 +0,0 @@\n-b'
  expect(patchSummary(deletion).name).toBe('b.ts')
  expect(patchSummary(patch + deletion).name).toBe('2 files')
})

test('numbering follows both sides through chunks, missing newlines and new hunks', () => {
  const chunks = ['@@ -4,2 +7,3 @@\n context\n-old\n', '+new\n\\ No newline at end of file\n+next\n@@ -9 +20 @@\n context']
  const offsets = patchOffsets(chunks)
  expect(offsets).toEqual([undefined, { before: 6, after: 8 }])
  expect(patchLines(chunks[1]!, offsets[1]).rows.map(row => [row.before, row.after]))
    .toEqual([[null, 8], [null, null], [null, 9], [null, null], [9, 20]])
  expect(patchLines('+snippet').rows[0]!.after).toBeNull()
})
