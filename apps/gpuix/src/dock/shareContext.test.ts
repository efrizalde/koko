import { expect, test } from 'bun:test'
import { emptyThreadState, type Block, type ThreadState } from '../../../../packages/koko-client/src/transcript.ts'
import type { Thread } from '../../../../packages/koko-client/src/types.ts'
import { makeQuote, MAX_QUOTE_CHARS, mergeQuote, quoteFitsDraft, serializeQuote, type Quote } from '../composer/quotes.ts'
import { onComposerInsertQuote } from '../composer/store.ts'
import { closePaneState, createPane, setPane } from '../state.ts'
import { sideHistory } from '../transcript/sideHistory.ts'
import { addSideContext, addSideSnapshot, canShareSideContext } from './shareContext.ts'

const at = '2026-01-01T00:00:00Z'
const host: Thread = {
  id: 'context-host', title: 'Check tests', project_id: 'repo', cwd: '/repo', provider: { kind: 'codex', instance: 'default' },
  status: 'idle', permission_mode: 'supervised', pinned: false, created_at: at, updated_at: at, last_seq: 1,
}
const side: Thread = {
  ...host, id: 'context-side', forked_from: { thread_id: host.id, turn_id: 'old', title: host.title, conversation: 'native', environment: 'local' },
}
const fork: Block = { kind: 'forked', id: 'fork', seq: 2, at, turnId: 'old', sourceThreadId: host.id, sourceTurnId: 'old', sourceTitle: host.title, conversation: 'native', environment: 'local' }
const answer: Extract<Block, { kind: 'assistant' }> = {
  kind: 'assistant', id: 'reply', messageId: 'reply', segment: 0, at, seq: 6, turnId: 'new', origin: { kind: 'root' },
  text: 'Run the parser tests.\nUse the local runner.', thinking: 'Private reasoning', complete: true,
}
const transcript = (blocks: Block[], thread = side): ThreadState => ({ ...emptyThreadState(), loaded: true, thread, blocks })

test('side chat starts at its own marker and keeps only new messages as history loads', () => {
  const inherited = { ...answer, turnId: 'old', seq: 1 }
  const ancestor = { ...fork, sourceThreadId: 'ancestor' }
  const copied = [ancestor, inherited, fork]
  expect(sideHistory(copied, side.forked_from)).toEqual({ marker: fork, blocks: [] })
  expect(sideHistory([answer], side.forked_from)).toEqual({ marker: null, blocks: [answer] })
  const full = [...copied, answer]
  expect(sideHistory(full, side.forked_from)).toEqual({ marker: fork, blocks: [answer] })
  expect(sideHistory(full).blocks).toBe(full)
})

test('only settled messages after the direct fork qualify, including a paged tail without its marker', () => {
  const inherited = { ...answer, turnId: 'old', seq: 1 }
  const reverted: Block = { kind: 'reverted', id: 'undo', at, seq: 7, turnId: 'new', commit: 'abc', filesRestored: false, conversation: 'forked' }
  expect(canShareSideContext(host.id, transcript([inherited, fork]))).toBe(false)
  expect(canShareSideContext(host.id, transcript([fork, answer, reverted]))).toBe(false)
  expect(canShareSideContext(host.id, transcript([fork, answer], { ...side, status: 'running' }))).toBe(false)
  expect(canShareSideContext('unrelated', transcript([fork, answer]))).toBe(false)
  expect(canShareSideContext(host.id, transcript([answer]))).toBe(false)
  expect(canShareSideContext(host.id, { ...transcript([answer]), nextBeforeSeq: 5 })).toBe(true)
})

test('a side chat updates one editable citation on its own host pane without exposing inherited or private work', () => {
  const target = 'share-context-main', source = 'share-context-side'
  createPane(target)
  createPane(source)
  const open = transcript([
    { ...answer, turnId: 'old', seq: 1, text: 'Inherited' }, fork,
    { kind: 'user', id: 'question', at, turnId: 'new', seq: 3, message: { parts: [{ type: 'text', text: 'Which tests?' }] } },
    { kind: 'tool', id: 'tool', at, turnId: 'new', seq: 4, origin: { kind: 'root' }, call: { id: 'tool', name: 'read', input: 'private path' }, stream: '', output: 'private output', isError: false, complete: true },
    { ...answer, seq: 5, text: 'Nested agent', origin: { kind: 'agent', task_id: 'private' } }, answer,
  ])
  const existing = makeQuote('held', 'Do not replace', host.id, 1)!
  let quotes = [existing]
  const add = () => addSideContext(host.id, side.id, target, source)
  const off = onComposerInsertQuote(`${target}:thread:${host.id}`, (quote: Quote) => {
    const previous = quotes
    quotes = mergeQuote(quotes, quote)
    return quotes !== previous
  })
  try {
    setPane(target, { selectedId: host.id, open: transcript([], host) })
    setPane(source, { selectedId: side.id, open, machineId: 'another-machine' })
    expect(add()).toBe(false)
    setPane(source, { machineId: undefined })
    expect(add()).toBe(true)
    expect(add()).toBe(false)
    expect(quotes[0]).toBe(existing)
    const quote = quotes[1]!
    expect(serializeQuote(quote)).toBe('Quoting the side chat:\n> User: Which tests?\n> \n> Assistant: Run the parser tests.\n> Use the local runner.')
    expect(quoteFitsDraft(quote, host.id, 'another-machine')).toBe(false)
    expect(quoteFitsDraft(quote, side.id)).toBe(false)
    quotes[1] = { ...quote, comment: 'Start here.' }
    setPane(source, { open: transcript([fork, { ...answer, text: 'New answer ' + 'x'.repeat(MAX_QUOTE_CHARS) }]) })
    expect(add()).toBe(true)
    expect(quotes).toHaveLength(2)
    expect(quotes[1]).toMatchObject({ truncated: true, comment: 'Start here.' })
    expect(quotes[1]!.text.startsWith('Assistant: New answer')).toBe(true)
    expect(quotes[1]!.text.length).toBeLessThanOrEqual(MAX_QUOTE_CHARS)
    setPane(target, { selectedId: 'switched' })
    expect(add()).toBe(false)
  } finally {
    off()
    closePaneState(source)
    closePaneState(target)
  }
})

test('a side excerpt fetched without opening a pane cannot cross machines or use another fork', () => {
  const pane = 'share-snapshot-host'
  createPane(pane)
  const quotes: Quote[] = []
  const off = onComposerInsertQuote(`${pane}:thread:${host.id}`, quote => { quotes.push(quote); return true })
  try {
    setPane(pane, { selectedId: host.id, open: transcript([], host), machineId: 'remote' })
    const page = transcript([fork, answer])
    expect(addSideSnapshot(host.id, side.id, pane, page, 'other')).toBe(false)
    expect(addSideSnapshot(host.id, 'another-fork', pane, page, 'remote')).toBe(false)
    expect(quotes).toEqual([])
    expect(addSideSnapshot(host.id, side.id, pane, page, 'remote')).toBe(true)
    expect(quotes[0]).toMatchObject({ sourceThreadId: side.id, side: { hostId: host.id, machineId: 'remote' }, text: `Assistant: ${answer.text}` })
  } finally {
    off()
    closePaneState(pane)
  }
})
