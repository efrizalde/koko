// Anchoring across refresh, stale marking, and composer insertion content
// for diff line comments (#105).
import { expect, test } from 'bun:test'
import {
  firstChangedLine,
  quoteRange,
  reanchorComment,
  serializeDiffComment,
  serializeDiffComments,
  type DiffComment,
} from './diffComments.ts'
import {
  clearDiffComments,
  diffCommentsFor,
  queueDiffComment,
  revalidateDiffComments,
  staleDiffComments,
} from './diffCommentQueue.ts'

const PATCH = `diff --git a/src/a.ts b/src/a.ts
--- a/src/a.ts
+++ b/src/a.ts
@@ -1,4 +1,4 @@
 const a = 1
-const b = 2
+const b = 3
 const c = 4
 const d = 5
`

const comment = (patch: Partial<DiffComment> = {}): DiffComment => ({
  id: 'c1',
  path: 'src/a.ts',
  side: 'new',
  startLine: 2,
  endLine: 3,
  quoted: quoteRange(PATCH, 'src/a.ts', 'new', 2, 3),
  text: 'why 3?',
  stale: false,
  source: 'thread',
  ...patch,
})

test('a range quotes exactly its lines, markers by kind', () => {
  expect(quoteRange(PATCH, 'src/a.ts', 'new', 2, 3)).toEqual([
    { kind: 'add', text: 'const b = 3' },
    { kind: 'ctx', text: 'const c = 4' },
  ])
  expect(quoteRange(PATCH, 'src/a.ts', 'old', 2, 2)).toEqual([{ kind: 'del', text: 'const b = 2' }])
  expect(firstChangedLine(PATCH, 'src/a.ts')).toEqual({ side: 'old', line: 2 })
})

test('refreshing the same diff keeps the anchor', () => {
  const held = comment()
  expect(reanchorComment(held, PATCH)).toBe(held)
})

test('a block that moved as one piece keeps its comment on the quoted lines', () => {
  const moved = PATCH.replace('@@ -1,4 +1,4 @@', '@@ -1,4 +3,4 @@')
  const next = reanchorComment(comment(), moved)
  expect(next.stale).toBe(false)
  expect(next.startLine).toBe(4)
  expect(next.endLine).toBe(5)
})

test('changed quoted lines mark the comment stale, never re-pointed', () => {
  const changed = PATCH.replace('const b = 3', 'const b = 30')
  const next = reanchorComment(comment(), changed)
  expect(next.stale).toBe(true)
  expect(next.startLine).toBe(2)
})

test('a vanished file and an ambiguous match both go stale', () => {
  expect(reanchorComment(comment(), '').stale).toBe(true)
  const twice = `diff --git a/src/a.ts b/src/a.ts
--- a/src/a.ts
+++ b/src/a.ts
@@ -1,2 +1,6 @@
+const b = 3
+const c = 4
 const x = 0
+const b = 3
+const c = 4
`
  expect(reanchorComment(comment(), twice).stale).toBe(true)
})

test('composer insertion is one structured block per comment', () => {
  const text = serializeDiffComments([comment(), comment({ id: 'c2', side: 'old', startLine: 2, endLine: 2, quoted: quoteRange(PATCH, 'src/a.ts', 'old', 2, 2), text: 'this guard was right' })])
  expect(text).toContain('Review comment on `src/a.ts#L2-L3` (lines 2-3):')
  expect(text).toContain('```diff\n+const b = 3\n const c = 4\n```')
  expect(text).toContain('why 3?')
  expect(text).toContain('Review comment on `src/a.ts#L2` (line 2, removed lines):')
  expect(text).toContain('-const b = 2')
  expect(text).toContain('Do not resolve or reply to the comments; I will resolve them.')
})

test('a stale comment says the code changed since, in its block', () => {
  const text = serializeDiffComment(comment({ stale: true }))
  expect(text).toContain('refers to code that has changed since it was written; check whether it still applies')
})

test('quoted backticks cannot close the fence early', () => {
  const text = serializeDiffComment(comment({ quoted: [{ kind: 'add', text: '```' }] }))
  expect(text).toContain('````diff\n+```\n````')
})

test('the queue revalidates only its own source and file', () => {
  clearDiffComments('t1')
  queueDiffComment('t1', comment())
  queueDiffComment('t1', comment({ id: 'c2', source: 'turn' }))
  revalidateDiffComments('t1', 'src/a.ts', 'thread', PATCH.replace('const b = 3', 'const b = 30'))
  const [thread, turn] = diffCommentsFor('t1')
  expect(thread!.stale).toBe(true)
  expect(turn!.stale).toBe(false)
  staleDiffComments('t1', 'turn')
  expect(diffCommentsFor('t1')[1]!.stale).toBe(true)
  clearDiffComments('t1')
  expect(diffCommentsFor('t1')).toEqual([])
})
