import { expect, test } from 'bun:test'
import { numberedToolRows, patchLines, patchOffsets, patchSummary } from './patchInfo.ts'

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

test('OMP excerpts move provider numbers to the gutter without swallowing table pipes', () => {
  const patch = 'diff a.md\n 30|# Title\n 49|\n-50|old\n+50|\n+51|| A | B |\n 51|next'
  expect(numberedToolRows(patch)?.map(row => [row.kind, row.lineNumber, row.gap, row.text])).toEqual([
    ['hunk', null, false, 'diff a.md'],
    ['plain', 30, false, '# Title'],
    ['plain', 49, true, ''],
    ['del', 50, false, 'old'],
    ['add', 50, false, ''],
    ['add', 51, false, '| A | B |'],
    ['plain', 51, false, 'next'],
  ])
  expect(numberedToolRows('@@ -1 +1 @@\n-1|old\n+1|new')).toBeNull()
  expect(numberedToolRows('+1|value\n+normal')).toBeNull()
})

test('OMP excerpt gaps ignore insertions, replacements and file boundaries', () => {
  const patch = ' 49|a\n+50|b\n+51|c\n+52|d\n 50|e\n-51|f\n+54|g\n 52|h\n 70|i\ndiff b.md\n 99|j'
  const rows = numberedToolRows(patch)!
  expect(rows.map(row => row.lineNumber)).toEqual([49, 50, 51, 52, 50, 51, 54, 52, 70, null, 99])
  expect(rows.filter(row => row.gap).map(row => row.lineNumber)).toEqual([70])
})
