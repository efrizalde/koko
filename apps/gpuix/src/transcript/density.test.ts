// Density filters: successes fold away, failures and live work stay, and
// minimal also drops intermediate narration. Errors show in every mode.
import { expect, test } from 'bun:test'
import type { Block } from '../../../../packages/koko-client/src/transcript.ts'
import { anyVisible, foldThoughts, matchesWork, memberVisible, narrationVisible, normalizeDensity, visibleChunks, visibleMembers } from './density.ts'

const tool = (id: string, complete: boolean, isError = false) => ({ kind: 'tool', id, complete, isError }) as unknown as Block
const task = (id: string, status: string) => ({ kind: 'runtime_task', id, task: { status } }) as unknown as Block
const thought = (id: string) => ({ kind: 'assistant', id, text: '', thinking: 'hmm', complete: true }) as unknown as Block
const narration = (id: string) => ({ kind: 'assistant', id, text: 'Working on it', thinking: '', complete: true }) as unknown as Block
const approval = (id: string) => ({ kind: 'approval', id }) as unknown as Block

test('an unknown saved value falls back to showing everything', () => {
  expect(normalizeDensity('hide-all')).toBe('hide-all')
  expect(normalizeDensity('banana')).toBe('all')
  expect(normalizeDensity(undefined)).toBe('all')
})

test('hide-successful keeps running and failed calls, drops settled successes', () => {
  const blocks = [tool('a', true), tool('b', false), tool('c', true, true), thought('d')]
  expect(visibleMembers(blocks, 'hide-successful').map((b) => b.id)).toEqual(['b', 'c', 'd'])
})

test('hide-all keeps only failures; minimal also drops thoughts', () => {
  const blocks = [tool('a', true), tool('b', false), tool('c', true, true), thought('d'), task('e', 'running'), task('f', 'failed')]
  expect(visibleMembers(blocks, 'hide-all').map((b) => b.id)).toEqual(['c', 'd', 'f'])
  expect(visibleMembers(blocks, 'minimal').map((b) => b.id)).toEqual(['c', 'f'])
})

test('hidden runs leave no branches before or after a failure, even with trailing narration', () => {
  const success = { kind: 'run' as const, blocks: [{ ...tool('ok', true), seq: 1 }] }
  const failure = { kind: 'run' as const, blocks: [tool('bad', true, true)] }
  const prose = { kind: 'single' as const, block: { ...narration('message'), seq: 3 } }
  const tail = { kind: 'run' as const, blocks: [tool('done', true)] }
  const chunks = [success, failure, prose, tail]
  expect(visibleChunks(chunks, 'all', null)).toBe(chunks)
  expect(visibleChunks(chunks, 'hide-successful', null)).toEqual([failure, prose])
  expect(visibleChunks(chunks, 'hide-all', null, 1)).toEqual([success, failure, prose])
  expect(visibleChunks(chunks, 'minimal', null)).toEqual([failure])
  expect(visibleChunks(chunks, 'minimal', null, 3)).toEqual([failure, prose])
})

test('live reasoning stays in every mode', () => {
  expect(memberVisible(thought('d'), 'minimal', 'd')).toBe(true)
  expect(memberVisible(thought('d'), 'minimal', null)).toBe(false)
})

test('approvals and other blocks always show', () => {
  for (const mode of ['hide-successful', 'hide-all', 'minimal'] as const) expect(memberVisible(approval('x'), mode)).toBe(true)
})

test('narration hides only in minimal', () => {
  expect(narrationVisible('all')).toBe(true)
  expect(narrationVisible('hide-all')).toBe(true)
  expect(narrationVisible('minimal')).toBe(false)
})

test('a fold of pure successes has nothing to show', () => {
  const blocks = [tool('a', true), tool('b', true), thought('c')]
  expect(anyVisible(blocks, 'hide-successful')).toBe(true)
  expect(anyVisible(blocks, 'hide-all')).toBe(true)
  expect(anyVisible(blocks, 'minimal')).toBe(false)
  expect(anyVisible([tool('a', true)], 'hide-successful')).toBe(false)
  expect(anyVisible([narration('n')], 'minimal')).toBe(false)
  expect(anyVisible([narration('n')], 'hide-all')).toBe(true)
})

test('repeated thoughts fold together, preserving failures, live thinking and the original reveal order', () => {
  const blocks = [thought('a'), tool('b', true, true), thought('c'), tool('d', true), thought('live')]
  const folded = foldThoughts(blocks, 'live', false)
  expect(folded.count).toBe(2)
  expect(folded.rows.map(b => b.id)).toEqual(['b', 'd', 'live'])
  expect(foldThoughts(blocks, 'live', true).rows).toBe(blocks)
  expect(foldThoughts(blocks.slice(0, 2), null, false).count).toBe(0)
})

test('hidden parents yield their visible children and Find restores the full path', () => {
  const call = (seq: number, complete = true, isError = false) => ({
    ...tool(String(seq), complete, isError), seq, call: { id: String(seq) },
  }) as Extract<Block, { kind: 'tool' }>
  const root = call(1), parent = call(2), success = call(3)
  const nested = new Map([['1', [parent]], ['2', [success]]])
  const run = { kind: 'run' as const, blocks: [root] }
  expect(matchesWork(root, 3, nested)).toBe(true)
  expect(matchesWork(root, 4, nested)).toBe(false)
  expect(visibleChunks([run], 'minimal', null, 3, nested)).toEqual([run])
  expect(visibleChunks([run], 'minimal', null, 4, nested)).toEqual([])
  const running = call(4, false), failure = call(5, true, true)
  nested.set('2', [success, running])
  expect(anyVisible([root], 'hide-successful', null, nested)).toBe(true)
  expect(anyVisible([root], 'hide-all', null, nested)).toBe(false)
  nested.set('2', [success, running, failure])
  for (const mode of ['all', 'hide-successful', 'hide-all', 'minimal'] as const) {
    expect(anyVisible([root], mode, null, nested)).toBe(true)
    expect(visibleChunks([run], mode, null, undefined, nested)).toEqual([run])
    expect(visibleMembers([root], mode, null, nested)).toEqual(
      mode === 'all' ? [root] : mode === 'hide-successful' ? [running, failure] : [failure],
    )
    expect(visibleMembers([success, running, failure], mode, null, nested)).toEqual(
      mode === 'all' ? [success, running, failure] : mode === 'hide-successful' ? [running, failure] : [failure],
    )
  }
})

test('filtering across page boundaries keeps only visible runs in order, including a Find hit', () => {
  const runs = Array.from({ length: 80 }, (_, seq) => ({
    kind: 'run' as const, blocks: [{ ...tool(String(seq), true, seq % 2 === 0), seq }],
  }))
  const visible = visibleChunks(runs, 'hide-successful', null, 33)
  expect(visible).toEqual(runs.filter((_, i) => i % 2 === 0 || i === 33))
  expect(visible.at(-1)).toBe(runs[78])
})
