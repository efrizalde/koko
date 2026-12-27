// Display-option patch work: whitespace-only hunks fold away, find counts
// content lines only, split rows pair removals with additions, and word
// segments pick out the changed tokens inside a paired line.
import { expect, test } from 'bun:test'
import { diffViewport, findInPatch, findInVisiblePatches, hunkPatch, hideWhitespaceOnly, hunkWordSegments, lineRangePatch, patchCopyVerdict, pickedRows, splitRows, whitespaceHiddenLabel, wordDiffSegments } from './diffPatch.ts'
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

test('whitespace-only lines inside a mixed hunk read as context', () => {
  const mixed = `diff --git a/a.ts b/a.ts
--- a/a.ts
+++ b/a.ts
@@ -1,4 +1,4 @@
 const a = 1
-  indented()
-const b = 2
+    indented()
+const b = 3
 const c = 4`
  const result = hideWhitespaceOnly(mixed)
  expect(result.hiddenHunks).toBe(0)
  expect(result.hiddenLines).toBe(1)
  expect(result.whitespaceOnly).toBe(false)
  // The pair becomes context in the added spelling; the real change stays,
  // and the hunk header counts still match the body.
  expect(result.patch).toContain('     indented()')
  expect(result.patch).not.toContain('-  indented()')
  expect(result.patch).toContain('-const b = 2')
  expect(result.patch).toContain('+const b = 3')
  const lines = parseUnifiedDiff(result.patch)[0]!.hunks[0]!.lines
  expect(lines.map((l) => [l.kind, l.oldNo, l.newNo])).toEqual([
    ['ctx', 1, 1],
    ['ctx', 2, 2],
    ['del', 3, null],
    ['add', null, 3],
    ['ctx', 4, 4],
  ])
  expect(whitespaceHiddenLabel(0, 1)).toBe('1 whitespace-only line hidden.')
  expect(whitespaceHiddenLabel(1, 2)).toBe('1 whitespace-only hunk and 2 whitespace-only lines hidden.')
  expect(whitespaceHiddenLabel(0, 0)).toBeNull()
})

test('a hunk fragment carries the file header and only that hunk', () => {
  const first = hunkPatch(PATCH, 0)!
  expect(first).toContain('diff --git a/a.ts b/a.ts')
  expect(first).toContain('const b = 3')
  expect(first).not.toContain('indented()')
  const second = hunkPatch(PATCH, 1)!
  expect(second).toContain('@@ -10,2 +10,2 @@')
  expect(second).not.toContain('const b')
  expect(hunkPatch(PATCH, 2)).toBeNull()
  // A deleted line that looks like a header stays body, bounded by counts.
  const tricky = 'diff --git a/a.ts b/a.ts\n--- a/a.ts\n+++ b/a.ts\n@@ -1,2 +1,1 @@\n--- comment\n keep\n'
  expect(hunkPatch(tricky, 0)).toContain('--- comment')
  // Rename and binary patches fall back to whole-file staging.
  expect(hunkPatch('diff --git a/a.ts b/b.ts\nrename from a.ts\nrename to b.ts\n@@ -1,1 +1,1 @@\n-x\n+y\n', 0)).toBeNull()
  expect(hunkPatch('diff --git a/a.bin b/a.bin\nBinary files a/a.bin and b/a.bin differ\n', 0)).toBeNull()
})

test('a line range stages only its changed lines, the rest reads as context', () => {
  const patch = `diff --git a/a.ts b/a.ts
--- a/a.ts
+++ b/a.ts
@@ -1,4 +1,4 @@
 const a = 1
-const b = 2
-const c = 4
+const b = 3
+const c = 5
 const d = 6
`
  // Picking one addition on the new side: both removals become context
  // and the other addition drops out, as interactive staging reads it.
  const first = lineRangePatch(patch, 'new', 2, 2)
  expect(first.ok).toBe(true)
  if (first.ok) {
    expect(first.hunkIndex).toBe(0)
    expect(first.changed).toBe(1)
    expect(first.patch).toContain('@@ -1,4 +1,5 @@')
    expect(first.patch).toContain(' const b = 2\n const c = 4\n+const b = 3')
    expect(first.patch).not.toContain('const c = 5')
  }
  // Picking one removal on the old side drops both additions.
  const removed = lineRangePatch(patch, 'old', 2, 2)
  expect(removed.ok && removed.changed).toBe(1)
  if (removed.ok) {
    expect(removed.patch).toContain('@@ -1,4 +1,3 @@')
    expect(removed.patch).toContain('-const b = 2\n const c = 4')
    expect(removed.patch).not.toContain('const b = 3')
  }
  // A context-only range and a range the diff does not show are refused.
  expect(lineRangePatch(patch, 'new', 1, 1).ok).toBe(false)
  expect(lineRangePatch(patch, 'new', 40, 41).ok).toBe(false)
})

test('the picked rows span the lines between the pick ends', () => {
  const hunks = parseUnifiedDiff(`diff --git a/a.ts b/a.ts
--- a/a.ts
+++ b/a.ts
@@ -1,4 +1,4 @@
 const a = 1
-const b = 2
-const c = 4
+const b = 3
+const c = 5
 const d = 6
`)[0]!.hunks
  expect(hunks[0]!.lines).toHaveLength(6)
  // One removed line picks only itself, not the unpicked removal beside it.
  expect([...pickedRows(hunks, { side: 'old', startLine: 2, endLine: 2 })]).toEqual(['0:1'])
  // A context-to-context pick covers the changed lines between its ends,
  // which ride along when the range stages. Reversed ends read the same.
  expect([...pickedRows(hunks, { side: 'new', startLine: 4, endLine: 1 })]).toEqual(['0:0', '0:1', '0:2', '0:3', '0:4', '0:5'])
  expect(pickedRows(hunks, { side: 'new', startLine: 40, endLine: 41 }).size).toBe(0)
})

test('a line range inside a larger block stages exactly the picked line', () => {
  const patch = `diff --git a/a.ts b/a.ts
--- a/a.ts
+++ b/a.ts
@@ -1,3 +1,3 @@
-old one
-old two
+new one
+new two
 keep
`
  const picked = lineRangePatch(patch, 'new', 1, 1)
  expect(picked.ok).toBe(true)
  if (picked.ok) {
    expect(picked.changed).toBe(1)
    expect(picked.patch).toContain('@@ -1,3 +1,4 @@')
    expect(picked.patch).toContain(' old one\n old two\n+new one')
    expect(picked.patch).not.toContain('new two')
  }
})

test('a line range refuses to cross hunks or split a no-newline ending', () => {
  const two = `diff --git a/a.ts b/a.ts
--- a/a.ts
+++ b/a.ts
@@ -1,2 +1,2 @@
-old one
+new one
 keep
@@ -10,2 +10,2 @@
-old two
+new two
 keep
`
  const crossed = lineRangePatch(two, 'new', 1, 10)
  expect(crossed.ok).toBe(false)
  if (!crossed.ok) expect(crossed.reason).toContain('one hunk')
  const noNewline = 'diff --git a/a.ts b/a.ts\n--- a/a.ts\n+++ b/a.ts\n@@ -1,2 +1,2 @@\n-old\n+new\n-last\n\\ No newline at end of file\n+final\n\\ No newline at end of file\n'
  const partial = lineRangePatch(noNewline, 'new', 1, 1)
  expect(partial.ok).toBe(false)
  if (!partial.ok) expect(partial.reason).toContain('without a newline')
  // Even a whole-side pick leaves the other side out, so it refuses too.
  // The hunk control stages this file's ending instead.
  expect(lineRangePatch(noNewline, 'new', 1, 2).ok).toBe(false)
  expect(lineRangePatch(noNewline, 'old', 1, 2).ok).toBe(false)
})

test('a line range in an added file keeps only the picked additions', () => {
  const added = `diff --git a/new.ts b/new.ts
new file mode 100644
--- /dev/null
+++ b/new.ts
@@ -0,0 +1,3 @@
+one
+two
+three
`
  const picked = lineRangePatch(added, 'new', 2, 3)
  expect(picked.ok).toBe(true)
  if (picked.ok) {
    expect(picked.patch).toContain('@@ -0,0 +1,2 @@')
    expect(picked.patch).not.toContain('+one')
    expect(picked.patch).toContain('+two\n+three')
  }
})

test('find counts content lines, not headers', () => {
  expect(findInPatch(PATCH, 'const b').count).toBe(2)
  expect(findInPatch(PATCH, 'a.ts').count).toBe(0)
  expect(findInPatch(PATCH, '  ').count).toBe(0)
  const match = findInPatch(PATCH, 'INDENTED')
  expect(match.count).toBe(2)
  expect(match.lines[0]).toEqual({ kind: 'del', text: '  indented()', oldNo: 10, newNo: null })
})

test('find counts only visible files, not patches loaded before filtering', () => {
  const patches = new Map([['a.ts', PATCH], ['b.ts', PATCH]])
  const visible = findInVisiblePatches(patches, ['a.ts'], 'const b')
  expect([...visible.keys()]).toEqual(['a.ts'])
  expect([...visible.values()].reduce((n, m) => n + m.count, 0)).toBe(2)
  expect(findInVisiblePatches(patches, [], 'const b').size).toBe(0)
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
