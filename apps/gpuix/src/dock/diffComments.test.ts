// Anchoring across refresh, stale marking, and composer insertion content
// for diff line comments (#105).
import { expect, test } from 'bun:test'
import {
  diffCommentTruncated,
  firstChangedLine,
  firstLineOnSide,
  MAX_DIFF_COMMENT_THREADS,
  MAX_QUOTED_LINES,
  quoteRange,
  reanchorComment,
  serializeDiffComment,
  serializeDiffComments,
  staleAgainstThreadPatch,
  type DiffComment,
} from './diffComments.ts'
import { createDiffCommentQueue } from './diffCommentQueue.ts'

function queueStore(initial?: unknown) {
  let saved: Record<string, DiffComment[]> | undefined
  const store = createDiffCommentQueue(() => initial, (queues) => { saved = queues })
  return { store, saved: () => saved }
}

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

test('the side switch lands on each side first changed line', () => {
  expect(firstLineOnSide(PATCH, 'src/a.ts', 'new')).toBe(2)
  expect(firstLineOnSide(PATCH, 'src/a.ts', 'old')).toBe(2)
  const addedOnly = PATCH.replace('-const b = 2\n', '')
  expect(firstLineOnSide(addedOnly, 'src/a.ts', 'old')).toBe(1)
  const noOld = `diff --git a/src/a.ts b/src/a.ts\n--- /dev/null\n+++ b/src/a.ts\n@@ -0,0 +1,1 @@\n+const a = 1\n`
  expect(firstLineOnSide(noOld, 'src/a.ts', 'old')).toBeNull()
  expect(firstLineOnSide(noOld, 'src/a.ts', 'new')).toBe(1)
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

const RENAMED = `diff --git a/src/a.ts b/src/b.ts
similarity index 90%
rename from src/a.ts
rename to src/b.ts
--- a/src/a.ts
+++ b/src/b.ts
@@ -1,4 +1,4 @@
 const a = 1
-const b = 2
+const b = 3
 const c = 4
 const d = 5
`

test('a renamed file keeps its comment on the quoted lines under the new path', () => {
  const next = reanchorComment(comment(), RENAMED)
  expect(next.path).toBe('src/b.ts')
  expect(next.stale).toBe(false)
  expect(next.startLine).toBe(2)
  // A group thread prefixes the repository on the comment path.
  const grouped = reanchorComment(comment({ path: 'api/src/a.ts' }), RENAMED)
  expect(grouped.path).toBe('api/src/b.ts')
  expect(grouped.stale).toBe(false)
})

test('a rename that also changed the quoted lines goes stale under the new path', () => {
  const next = reanchorComment(comment(), RENAMED.replace('const b = 3', 'const b = 30'))
  expect(next.path).toBe('src/b.ts')
  expect(next.stale).toBe(true)
  expect(next.startLine).toBe(2)
})

test('the queue revalidates a renamed file under its new path only', () => {
  const { store } = queueStore()
  store.queue('t1', comment())
  store.queue('t1', comment({ id: 'c2', source: 'turn' }))
  store.revalidate('t1', 'src/b.ts', 'thread', RENAMED)
  const [thread, turn] = store.commentsFor('t1')
  expect(thread!.path).toBe('src/b.ts')
  expect(thread!.stale).toBe(false)
  expect(turn!.path).toBe('src/a.ts')
})

test('a multi-file patch never quotes another file for a missing path', () => {
  const other = PATCH.replaceAll('src/a.ts', 'src/other.ts')
  expect(quoteRange(PATCH + other, 'src/missing.ts', 'new', 2, 3)).toEqual([])
  expect(reanchorComment(comment({ path: 'src/missing.ts' }), PATCH + other).stale).toBe(true)
  // A per-file patch still quotes when the header path differs, as a group
  // thread repository prefix makes it differ.
  expect(quoteRange(PATCH, 'api/src/a.ts', 'new', 2, 3)).toHaveLength(2)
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

test('a quote past the cap says so in the block, flagged or legacy', () => {
  const wide = Array.from({ length: MAX_QUOTED_LINES + 5 }, (_, i) => `+line ${i + 1}`).join('\n')
  const patch = `diff --git a/src/a.ts b/src/a.ts\n--- a/src/a.ts\n+++ b/src/a.ts\n@@ -0,0 +1,${MAX_QUOTED_LINES + 5} @@\n${wide}\n`
  const quoted = quoteRange(patch, 'src/a.ts', 'new', 1, MAX_QUOTED_LINES + 5)
  expect(quoted).toHaveLength(MAX_QUOTED_LINES)
  expect(quoteRange(patch, 'src/a.ts', 'new', 1, MAX_QUOTED_LINES + 5, MAX_QUOTED_LINES + 1)).toHaveLength(MAX_QUOTED_LINES + 1)
  const flagged = comment({ startLine: 1, endLine: MAX_QUOTED_LINES + 5, quoted, truncated: true })
  const legacy = comment({ startLine: 1, endLine: MAX_QUOTED_LINES + 5, quoted })
  for (const entry of [flagged, legacy]) {
    expect(diffCommentTruncated(entry)).toBe(true)
    expect(serializeDiffComment(entry)).toContain(`Quote truncated to the first ${MAX_QUOTED_LINES} lines of this range.`)
  }
  expect(diffCommentTruncated(comment())).toBe(false)
  expect(serializeDiffComment(comment())).not.toContain('Quote truncated')
  const { store } = queueStore({ t1: [flagged, { ...flagged, id: 'c2', truncated: 'yes' }] })
  expect(store.commentsFor('t1')).toEqual([flagged])
})

test('a moved truncated quote keeps its range width', () => {
  const moved = PATCH.replace('@@ -1,4 +1,4 @@', '@@ -1,4 +3,4 @@')
  const next = reanchorComment(comment({ endLine: 9, truncated: true }), moved)
  expect(next.stale).toBe(false)
  expect(next.startLine).toBe(4)
  expect(next.endLine).toBe(11)
  expect(next.truncated).toBe(true)
})

test('quoted backticks cannot close the fence early', () => {
  const text = serializeDiffComment(comment({ quoted: [{ kind: 'add', text: '```' }] }))
  expect(text).toContain('````diff\n+```\n````')
})

test('the queue revalidates only its own source and file', () => {
  const { store } = queueStore()
  store.queue('t1', comment())
  store.queue('t1', comment({ id: 'c2', source: 'turn' }))
  store.revalidate('t1', 'src/a.ts', 'thread', PATCH.replace('const b = 3', 'const b = 30'))
  const [thread, turn] = store.commentsFor('t1')
  expect(thread!.stale).toBe(true)
  expect(turn!.stale).toBe(false)
  store.stale('t1', 'turn')
  expect(store.commentsFor('t1')[1]!.stale).toBe(true)
  store.clear('t1')
  expect(store.commentsFor('t1')).toEqual([])
})

test('a turn comment goes stale when a later turn changed its added lines', () => {
  const turn = comment({ source: 'turn:t1', endLine: 2, quoted: quoteRange(PATCH, 'src/a.ts', 'new', 2, 2) })
  // The cumulative thread patch still shows the quoted line: current, even
  // when the block moved to another range.
  expect(staleAgainstThreadPatch(turn, PATCH)).toBe(turn)
  expect(staleAgainstThreadPatch(turn, PATCH.replace('@@ -1,4 +1,4 @@', '@@ -1,4 +3,4 @@'))).toBe(turn)
  // A later turn changed the line, or removed it outright: stale, range kept.
  const changed = staleAgainstThreadPatch(turn, PATCH.replace('const b = 3', 'const b = 30'))
  expect(changed.stale).toBe(true)
  expect(changed.startLine).toBe(2)
  expect(staleAgainstThreadPatch(turn, '').stale).toBe(true)
  // A mixed quote rechecks its added lines: context lines prove nothing
  // (the cumulative patch trims them), so a changed added line goes stale
  // while a trimmed or changed context line alone does not stale it.
  const withContext = comment({ source: 'turn:t1' })
  expect(staleAgainstThreadPatch(withContext, PATCH)).toBe(withContext)
  expect(staleAgainstThreadPatch(withContext, PATCH.replace(' const c = 4\n', ''))).toBe(withContext)
  expect(staleAgainstThreadPatch(withContext, PATCH.replace('const c = 4', 'const c = 40'))).toBe(withContext)
  expect(staleAgainstThreadPatch(withContext, PATCH.replace('const b = 3', 'const b = 30')).stale).toBe(true)
  // Added runs split by a context line each have to survive on their own.
  const twoRuns = comment({
    source: 'turn:t1',
    endLine: 5,
    quoted: [
      { kind: 'add', text: 'const b = 3' },
      { kind: 'ctx', text: 'const c = 4' },
      { kind: 'add', text: 'const e = 6' },
    ],
  })
  const bothRuns = PATCH.replace(' const d = 5\n', ' const d = 5\n+const e = 6\n')
  expect(staleAgainstThreadPatch(twoRuns, bothRuns)).toBe(twoRuns)
  expect(staleAgainstThreadPatch(twoRuns, bothRuns.replace('const e = 6', 'const e = 60')).stale).toBe(true)
  // A quote with no added lines, or on removed lines, can be absent from
  // the cumulative patch without having changed, so it is left as it is.
  const contextOnly = comment({ source: 'turn:t1', startLine: 3, endLine: 3, quoted: quoteRange(PATCH, 'src/a.ts', 'new', 3, 3) })
  expect(staleAgainstThreadPatch(contextOnly, '')).toBe(contextOnly)
  const removed = comment({ source: 'turn:t1', side: 'old', endLine: 2, quoted: quoteRange(PATCH, 'src/a.ts', 'old', 2, 2) })
  expect(staleAgainstThreadPatch(removed, '')).toBe(removed)
  // Already stale stays stale, and a multi-file patch for other files proves nothing.
  const stale = comment({ source: 'turn:t1', stale: true, endLine: 2, quoted: turn.quoted })
  expect(staleAgainstThreadPatch(stale, PATCH)).toBe(stale)
  const other = PATCH.replaceAll('src/a.ts', 'src/other.ts')
  expect(staleAgainstThreadPatch(turn, PATCH + other)).toBe(turn)
  expect(staleAgainstThreadPatch(turn, other + PATCH.replaceAll('src/a.ts', 'src/third.ts'))).toBe(turn)
  // A rename in the cumulative patch keeps the file: the comment follows it
  // to the new path, and a line changed under the new name still goes stale.
  const renamed = `diff --git a/src/a.ts b/src/b.ts
similarity index 80%
rename from src/a.ts
rename to src/b.ts
--- a/src/a.ts
+++ b/src/b.ts
@@ -1,4 +1,4 @@
 const a = 1
-const b = 2
+const b = 3
 const c = 4
 const d = 5
`
  const followed = staleAgainstThreadPatch(turn, renamed)
  expect(followed.path).toBe('src/b.ts')
  expect(followed.stale).toBe(false)
  const renamedChanged = staleAgainstThreadPatch(turn, renamed.replace('const b = 3', 'const b = 30'))
  expect(renamedChanged.path).toBe('src/b.ts')
  expect(renamedChanged.stale).toBe(true)
  // The rename is found inside a multi-file cumulative patch too.
  expect(staleAgainstThreadPatch(turn, other + renamed.replace('const b = 3', 'const b = 30')).stale).toBe(true)
})

test('the queue rechecks turn and commit comments against the thread patch only', () => {
  const { store } = queueStore()
  const added = quoteRange(PATCH, 'src/a.ts', 'new', 2, 2)
  store.queue('t1', comment({ id: 'c1', source: 'turn:old', endLine: 2, quoted: added }))
  store.queue('t1', comment({ id: 'c2', source: 'commit:abc', endLine: 2, quoted: added }))
  store.queue('t1', comment({ id: 'c3', source: 'thread', endLine: 2, quoted: added }))
  store.queue('t1', comment({ id: 'c4', source: 'turn:old', path: 'src/other.ts', endLine: 2, quoted: added }))
  store.queue('t1', comment({ id: 'c5', source: 'turn:old' }))
  store.recheckAgainstThread('t1', 'src/a.ts', PATCH.replace('const b = 3', 'const b = 30'))
  expect(store.commentsFor('t1').map((entry) => entry.stale)).toEqual([true, true, false, false, true])
})

test('the queue rechecks a turn comment under the renamed file path', () => {
  const { store } = queueStore()
  const added = quoteRange(PATCH, 'src/a.ts', 'new', 2, 2)
  store.queue('t1', comment({ id: 'c1', source: 'turn:old', endLine: 2, quoted: added }))
  const renamed = PATCH
    .replace('diff --git a/src/a.ts b/src/a.ts', 'diff --git a/src/a.ts b/src/b.ts\nsimilarity index 80%\nrename from src/a.ts\nrename to src/b.ts')
    .replace('+++ b/src/a.ts', '+++ b/src/b.ts')
    .replace('const b = 3', 'const b = 30')
  store.recheckAgainstThread('t1', 'src/b.ts', renamed)
  const [entry] = store.commentsFor('t1')
  expect(entry!.path).toBe('src/b.ts')
  expect(entry!.stale).toBe(true)
})

test('queued comments survive a restart through the saved state', () => {
  const first = queueStore()
  first.store.queue('t1', comment())
  first.store.queue('t2', comment({ id: 'c2', stale: true }))
  first.store.update('t1', 'c1', { text: 'edited before restart' })
  const restarted = queueStore(first.saved())
  expect(restarted.store.commentsFor('t1')).toEqual([{ ...comment(), text: 'edited before restart' }])
  expect(restarted.store.commentsFor('t2')).toEqual([comment({ id: 'c2', stale: true })])
  restarted.store.remove('t2', 'c2')
  restarted.store.clear('t1')
  expect(restarted.saved()).toBeUndefined()
})

test('the thread cap drops the oldest queue from the live store too', () => {
  const { store, saved } = queueStore()
  for (let i = 0; i <= MAX_DIFF_COMMENT_THREADS; i++) store.queue(`t${i}`, comment({ id: `c${i}` }))
  expect(store.commentsFor('t0')).toEqual([])
  expect(store.commentsFor(`t${MAX_DIFF_COMMENT_THREADS}`)).toHaveLength(1)
  expect(Object.keys(saved() ?? {})).toHaveLength(MAX_DIFF_COMMENT_THREADS)
  expect(saved()?.t0).toBeUndefined()
})

test('saved comments that do not match the shape are dropped, not trusted', () => {
  const { store } = queueStore({
    t1: [
      comment(),
      comment(),
      { ...comment({ id: 'c2' }), side: 'sideways' },
      { ...comment({ id: 'c3' }), quoted: [{ kind: 'add' }] },
      { ...comment({ id: 'c4' }), startLine: 0 },
      'not a comment',
    ],
    t2: 'not a queue',
    '': [comment({ id: 'c5' })],
  })
  expect(store.commentsFor('t1')).toEqual([comment()])
  expect(store.commentsFor('t2')).toEqual([])
  expect(queueStore('junk').store.commentsFor('t1')).toEqual([])
  expect(queueStore(undefined).store.commentsFor('t1')).toEqual([])
})
