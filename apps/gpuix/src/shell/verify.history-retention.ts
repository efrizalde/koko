import assert from 'node:assert/strict'
import { KokoClient, type ConnectionStatus } from '../../../../packages/koko-client/src/client.ts'
import type { ThreadsGetResult } from '../../../../packages/koko-client/src/types.ts'
const at = '2026-10-18T00:00:00Z'
const firstSeq = 9923
const turns = Array.from({ length: 26 }, (_, turn) =>
  Array.from({ length: 3 }, (_, row) => ({
    role: 'assistant', id: `t${turn}-r${row}`, turn_id: `turn-${turn}`, seq: firstSeq + turn * 3 + row, at,
    origin: { kind: 'root' }, text: `Turn ${turn} row ${row} ${'transcript text '.repeat(20)}`, thinking: null, complete: true,
  }))).flat()
const page = (id: string, transcript: unknown[], nextBefore: number | null): ThreadsGetResult => ({
  thread: { id, last_seq: 10000 }, next_before_seq: nextBefore, transcript,
  pending_approvals: [], notes: { text: '', revision: 0 }, as_of_seq: 10000,
}) as unknown as ThreadsGetResult
const earlier = (before: number, through: number, id: string) => ({
  thread: { id: 'big', last_seq: through }, next_before_seq: before,
  transcript: [{ role: 'assistant', id, turn_id: 'turn', seq: before, at, origin: { kind: 'root' }, text: 'older page', thinking: null, complete: true }],
  pending_approvals: [], notes: { text: '', revision: 0 }, as_of_seq: through,
}) as unknown as ThreadsGetResult
const big = { id: 'big', project_id: 'project-1', title: '26 turn session', provider: { kind: 'claude-code', instance: 'default' }, status: 'idle', last_seq: 10000, created_at: at, updated_at: at, pinned: false }
const other = { ...big, id: 'other', title: 'Other', last_seq: 10000 }
const project = { id: 'project-1', name: 'Project', path: '/tmp/project-1', is_git: false, created_at: at, updated_at: at }
let otherReads = 0
const reads: { before: number; through: number; resolve: (value: ThreadsGetResult) => void }[] = []
let status!: (status: ConnectionStatus) => void
KokoClient.prototype.connect = () => {}
KokoClient.prototype.close = () => {}
KokoClient.prototype.onStatus = callback => { status = callback; return () => {} }
KokoClient.prototype.onNotification = () => () => {}
KokoClient.prototype.call = ((method: string, input: Record<string, unknown>) => {
  if (method === 'projects.list') return Promise.resolve({ projects: [project] })
  if (method === 'threads.list') return Promise.resolve({ threads: [big, other], activity: [] })
  if (method === 'threads.get') {
    if (input.before_seq === undefined) return Promise.resolve(input.thread_id === 'big' ? page('big', turns, firstSeq) : page('other', [], firstSeq))
    if (input.thread_id === 'other') { otherReads++; return Promise.resolve(page('other', [], null)) }
    const pending = Promise.withResolvers<ThreadsGetResult>()
    reads.push({ before: input.before_seq as number, through: input.through_seq as number, resolve: pending.resolve })
    return pending.promise
  }
  return Promise.reject(Error(`unexpected RPC ${method}`))
}) as typeof KokoClient.prototype.call
KokoClient.prototype.subscribeEvents = ((_params: unknown, _handler: unknown, onSubscribed?: (head: number, replay: { resumed: boolean; supported: boolean }) => void) => {
  queueMicrotask(() => onSubscribed?.(10000, { resumed: false, supported: false }))
  return { unsubscribe() {}, lastSeq: 10000 }
}) as typeof KokoClient.prototype.subscribeEvents

// Imported after the client mocks are installed, like the other verify fixtures.
const { connect, getState, resetClient, selectPaneThread } = await import('../state.ts')
const { loadEarlier } = await import('../transcript/store.ts')
async function waitFor(check: () => boolean, label: string) {
  const deadline = Date.now() + 2000
  while (!check()) {
    if (Date.now() > deadline) throw Error(`timed out: ${label}`)
    await Bun.sleep(5)
  }
}
await connect()
status('open')
await waitFor(() => getState().listsLoaded, 'lists')
await selectPaneThread('main', 'big')
await waitFor(() => getState().open.loaded && getState().open.blocks.length === turns.length, '26 turns loaded')
// Leaving before the 250 ms timer fires must not fetch or retain an older page for the hidden session.
await selectPaneThread('main', 'other')
await waitFor(() => getState().open.thread?.id === 'other', 'other open')
// The visible pane's later timer provides a checkpoint for the cancelled one.
await waitFor(() => otherReads === 1, 'visible pane primes history')
assert.equal(reads.length, 0, 'a session hidden before its timer fires sends no speculative read')

// Showing it again re-arms the speculative read, and the visible session still consumes it without a second RPC.
await selectPaneThread('main', 'big')
await waitFor(() => reads.length === 1, 'reopened session primes history')
assert.equal(reads[0]!.before, firstSeq)
assert.equal(reads[0]!.through, 10000)
reads[0]!.resolve(earlier(9000, 10000, 'older'))
await loadEarlier('main')
assert.equal(reads.length, 1, 'the visible session consumes the prepared page')
assert.ok(getState().open.blocks.some(block => block.id === 'older#0'), 'older row is shown')

// Prepare the next older page, then hide the session: the page must not stay retained.
await waitFor(() => reads.length === 2, 'next page primes')
reads[1]!.resolve(earlier(8000, 10000, 'older2'))
await selectPaneThread('main', 'other')
await waitFor(() => getState().open.thread?.id === 'other', 'other open again')
await selectPaneThread('main', 'big')
const demand = loadEarlier('main')
assert.equal(reads.length, 3, 'a lingering session drops speculative history it fetched while hidden')
reads[2]!.resolve(earlier(7000, 10000, 'older3'))
await demand
assert.equal(reads.length, 3)
resetClient()
