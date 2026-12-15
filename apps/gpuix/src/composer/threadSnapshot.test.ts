// Snapshot Markdown collection: paging a trimmed history back to its start.
import { expect, test } from 'bun:test'
import type { Block } from '../../../../packages/koko-client/src/transcript.ts'
import type { Thread } from '../../../../packages/koko-client/src/types.ts'
import { collectThreadSnapshotMarkdown, SNAPSHOT_MAX_PAGES, SNAPSHOT_PAGE_ROWS, type SnapshotHistoryPage } from './threadSnapshot.ts'

const thread = { title: 'Fix login', cwd: '/repo', provider: { kind: 'claude' }, model: null } as unknown as Thread
const user = (seq: number, text: string): Block =>
  ({ kind: 'user', id: `u${seq}`, turnId: `t${seq}`, at: '', seq, message: { parts: [{ type: 'text', text }] } }) as unknown as Block
const agent = (seq: number, text: string): Block =>
  ({ kind: 'assistant', id: `a${seq}`, turnId: `t${seq}`, at: '', seq, text, complete: true }) as unknown as Block

function pager(pages: Map<number | null, SnapshotHistoryPage>, asked: (number | null)[] = []) {
  return async (beforeSeq: number | null) => {
    asked.push(beforeSeq)
    const page = pages.get(beforeSeq)
    if (!page) throw Error(`unexpected cursor ${beforeSeq}`)
    return page
  }
}

test('a trimmed first page pages back until the whole conversation is collected, in order', async () => {
  const asked: (number | null)[] = []
  const markdown = await collectThreadSnapshotMarkdown(thread, 'vps', pager(new Map([
    // The first page is trimmed to the newest rows and also carries an
    // unfinished older row (seq 3); it belongs to an older page, once.
    [null, { blocks: [agent(3, 'still working'), user(50, 'third question'), agent(51, 'third answer')], nextBeforeSeq: 50, rowCount: SNAPSHOT_PAGE_ROWS }],
    [50, { blocks: [user(30, 'second question'), agent(31, 'second answer')], nextBeforeSeq: 30 }],
    [30, { blocks: [user(10, 'first question'), agent(3, 'still working'), agent(11, 'first answer')], nextBeforeSeq: null }],
  ]), asked))
  expect(asked).toEqual([null, 50, 30])
  const order = ['first question', 'first answer', 'second question', 'second answer', 'third question', 'third answer']
  const positions = order.map((text) => markdown!.indexOf(text))
  expect(positions.every((at, i) => at >= 0 && (i === 0 || at > positions[i - 1]!))).toBe(true)
  expect(markdown!.split('still working')).toHaveLength(2)
  expect(markdown).toContain('Machine: vps (away when this snapshot was taken)')
})

test('many pages collect without keeping the history rows, only the segments', async () => {
  const total = 40
  const markdown = await collectThreadSnapshotMarkdown(thread, null, async (beforeSeq) => {
    const newest = beforeSeq === null ? total : Math.floor(beforeSeq / 10)
    const seq = newest * 10
    return { blocks: [user(seq, `question ${newest}`)], nextBeforeSeq: newest > 1 ? seq - 5 : null }
  })
  expect(markdown).toContain('question 1')
  expect(markdown).toContain(`question ${total}`)
  expect(markdown!.indexOf('question 1')).toBeLessThan(markdown!.indexOf(`question ${total}`))
})

test('a repeated or non-progressing cursor fails instead of attaching a partial snapshot', async () => {
  const repeated = pager(new Map([
    [null, { blocks: [user(50, 'newest')], nextBeforeSeq: 50 }],
    [50, { blocks: [user(30, 'older')], nextBeforeSeq: 50 }],
  ]))
  await expect(collectThreadSnapshotMarkdown(thread, null, repeated)).rejects.toThrow('nothing was attached')
  const backwards = pager(new Map([[null, { blocks: [user(50, 'newest')], nextBeforeSeq: 0 }]]))
  await expect(collectThreadSnapshotMarkdown(thread, null, backwards)).rejects.toThrow('nothing was attached')
})

test('a full page with no cursor fails; a short page with no cursor is the start', async () => {
  const trimmed = pager(new Map([[null, { blocks: [user(50, 'newest')], nextBeforeSeq: undefined, rowCount: SNAPSHOT_PAGE_ROWS }]]))
  await expect(collectThreadSnapshotMarkdown(thread, null, trimmed)).rejects.toThrow('without a cursor')
  const whole = pager(new Map([[null, { blocks: [user(10, 'only question')], nextBeforeSeq: undefined, rowCount: 1 }]]))
  expect(await collectThreadSnapshotMarkdown(thread, null, whole)).toContain('only question')
})

test('paging is bounded, and an empty thread collects to nothing', async () => {
  let calls = 0
  const endless = async (beforeSeq: number | null) => {
    calls++
    const seq = beforeSeq === null ? SNAPSHOT_MAX_PAGES * 10 : beforeSeq
    return { blocks: [user(seq, `question ${seq}`)], nextBeforeSeq: seq - 10 }
  }
  await expect(collectThreadSnapshotMarkdown(thread, null, endless)).rejects.toThrow('nothing was attached')
  expect(calls).toBe(SNAPSHOT_MAX_PAGES)
  expect(await collectThreadSnapshotMarkdown(thread, null, pager(new Map([[null, { blocks: [], nextBeforeSeq: null }]])))).toBeNull()
})
