// Display-option patch work: whitespace-only hunks fold away, find counts
// content lines only, split rows pair removals with additions, and word
// segments pick out the changed tokens inside a paired line.
import { expect, test } from 'bun:test'
import { diffViewport, findInPatch, hideWhitespaceOnly, hunkWordSegments, patchCopyVerdict, splitRows, wordDiffSegments } from './diffPatch.ts'
import { parseUnifiedDiff } from '../shared/lib/diff.ts'

const PATCH = `diff --git a/a.ts b/a.ts
--- a/a.ts
+++ b/a.ts
@@ -1,3 +1,3 @@
 const a = 1
-const b = 2
+const b = 3
 const c = 4
@@ -10,2 +10,2 @@
-  indented()
+    indented()
 const d = 5
diff --git a/b.ts b/b.ts
--- a/b.ts
+++ b/b.ts
@@ -1,1 +1,1 @@
-old
+new
`

test('whitespace-only hunks hide, real changes stay', () => {
  const result = hideWhitespaceOnly(PATCH)
  expect(result.hiddenHunks).toBe(1)
  expect(result.whitespaceOnly).toBe(false)
  expect(result.patch).toContain('const b = 3')
  expect(result.patch).not.toContain('indented()')
  expect(result.patch).toContain('diff --git a/b.ts')
})

test('a patch of only whitespace changes says so', () => {
  const only = `diff --git a/a.ts b/a.ts
--- a/a.ts
+++ b/a.ts
@@ -1,1 +1,1 @@
-  x()
+    x()
`
  const result = hideWhitespaceOnly(only)
  expect(result.whitespaceOnly).toBe(true)
  expect(result.hiddenHunks).toBe(1)
})

test('find counts content lines, not headers', () => {
  expect(findInPatch(PATCH, 'const b').count).toBe(2)
  expect(findInPatch(PATCH, 'a.ts').count).toBe(0)
  expect(findInPatch(PATCH, '  ').count).toBe(0)
  const match = findInPatch(PATCH, 'INDENTED')
  expect(match.count).toBe(2)
  expect(match.lines[0]).toEqual({ kind: 'del', text: '  indented()', oldNo: 10, newNo: null })
})

test('split rows pair removals with additions and pad the short side', () => {
  const file = parseUnifiedDiff(PATCH)[0]!
  const rows = splitRows(file.hunks[0]!.lines)
  expect(rows.map((r) => [r.left?.text ?? null, r.right?.text ?? null])).toEqual([
    ['const a = 1', 'const a = 1'],
    ['const b = 2', 'const b = 3'],
    ['const c = 4', 'const c = 4'],
  ])
  const uneven = splitRows([
    { kind: 'del', text: 'one', oldNo: 1, newNo: null },
    { kind: 'del', text: 'two', oldNo: 2, newNo: null },
    { kind: 'add', text: 'uno', oldNo: null, newNo: 1 },
  ])
  expect(uneven.map((r) => [r.left?.text ?? null, r.right?.text ?? null])).toEqual([['one', 'uno'], ['two', null]])
})

test('copy-as-patch refuses truncated and binary diffs, never copies in part', () => {
  const files = [{ path: 'a.ts', binary: false }]
  expect(patchCopyVerdict({ patch: PATCH.trimEnd(), files })).toEqual({ ok: true, patch: PATCH })
  expect(patchCopyVerdict({ patch: PATCH, patch_truncated: true, files }).ok).toBe(false)
  const binary = patchCopyVerdict({ patch: PATCH, files: [...files, { path: 'logo.png', binary: true }] })
  expect(binary.ok).toBe(false)
  if (!binary.ok) expect(binary.reason).toContain('logo.png')
  expect(patchCopyVerdict({ patch: '', files: [] }).ok).toBe(false)
})

test('diff viewport counts context and leaves long lines horizontally scrollable', () => {
  expect(diffViewport(' context\n'.repeat(200)).bounded).toBe(false)
  expect(diffViewport(' context\n'.repeat(200) + '+edit').bounded).toBe(true)
  expect(diffViewport('+' + 'x'.repeat(500))).toEqual({ bounded: false, columns: 500 })
  expect(diffViewport('@@ -1 +1 @@\n-abc\n+\t界').columns).toBe(6)
})

test('word segments pick out only the changed tokens', () => {
  const { removed, added } = wordDiffSegments('const b = 2', 'const b = 3')
  expect(removed).toEqual([
    { text: 'const b = ', changed: false },
    { text: '2', changed: true },
  ])
  expect(added).toEqual([
    { text: 'const b = ', changed: false },
    { text: '3', changed: true },
  ])
  // Segments always reassemble the original line.
  const pair = wordDiffSegments('return render(oldName, count)', 'return render(newName, count + 1)')
  expect(pair.removed.map((s) => s.text).join('')).toBe('return render(oldName, count)')
  expect(pair.added.map((s) => s.text).join('')).toBe('return render(newName, count + 1)')
  expect(pair.removed.filter((s) => s.changed).map((s) => s.text)).toEqual(['oldName'])
  expect(pair.added.filter((s) => s.changed).map((s) => s.text)).toContain('newName')
})

test('a rewrite or an overlong line stays plain, never token-by-token noise', () => {
  const rewrite = wordDiffSegments('alpha beta gamma delta', 'one two three four five six')
  expect(rewrite.removed).toEqual([{ text: 'alpha beta gamma delta', changed: false }])
  expect(rewrite.added).toEqual([{ text: 'one two three four five six', changed: false }])
  const long = `${'word '.repeat(300)}end`
  expect(wordDiffSegments(long, `${long}!`).removed).toEqual([{ text: long, changed: false }])
  expect(wordDiffSegments('', 'new line').added).toEqual([{ text: 'new line', changed: false }])
})

test('hunk word segments pair removals with additions and skip the rest', () => {
  const file = parseUnifiedDiff(PATCH)[0]!
  const segments = hunkWordSegments(file.hunks[0]!.lines)
  const changed = [...segments.values()].flat().filter((s) => s.changed).map((s) => s.text)
  expect(changed).toEqual(['2', '3'])
  // Context lines and unpaired lines carry no entry.
  expect(segments.size).toBe(2)
})
