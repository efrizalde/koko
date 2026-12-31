import { afterEach, beforeEach, describe, expect, test } from 'bun:test'
import type { EventPayload } from '@gpuix/react'
import { createTurnGrouper, emptyThreadState, prependThreadHistory, seedFromGet, type ThreadState } from '../../../../packages/koko-client/src/transcript.ts'
import type { ThreadFindHit, ThreadsGetResult, TranscriptEntry } from '../../../../packages/koko-client/src/types.ts'
import { setKeyPlatform } from '../platform/keys.ts'
import { getFocusedPaneId, set } from '../state.ts'
import { noteTerminalFocus, terminalHasFocus } from '../terminal/focus.ts'
import { editorHasFocus, noteEditorFocus } from '../dock/editorFocus.ts'
import { setNav } from '../nav/store.ts'
import { resetAllBindings, setCommandBinding } from '../nav/keybindings.ts'
import { findRowIndex, pageInTarget, type FindRowInfo } from './jump.ts'
import { answerMatch, findRanges, matchesBefore, nthMatch, resolveSearchHit, searchHitPageDirection, searchJumpTarget, stepIndex, targetOf } from './model.ts'
import { bloodMatch } from '../transcript/blood.ts'
import { closeFind, findCount, findDay, findKey, findRange, getFind } from './store.ts'
import { onFindKey, registerOutputFind } from './keys.ts'

const hit = (seq: number, part: ThreadFindHit['part'], offset: number): ThreadFindHit => ({ seq, part, item_id: `item-${seq}`, offset, length: 5, snippet: '' })

describe('stepping through hits', () => {
  test('a hit knows which match of its block it is, and stepping wraps', () => {
    const hits = [hit(4, 'message', 0), hit(9, 'reasoning', 3), hit(9, 'message', 2), hit(9, 'message', 40), hit(12, 'tool_output', 7)]
    expect(targetOf(hits, 3, 1)).toMatchObject({ seq: 9, part: 'message', occurrence: 1 })
    expect(targetOf(hits, 2, 1)).toMatchObject({ seq: 9, part: 'message', occurrence: 0 })
    expect(stepIndex(4, 5, false)).toBe(0)
    expect(stepIndex(0, 5, true)).toBe(4)
    expect(stepIndex(-1, 5, true)).toBe(4)
    // The block shows fewer matches than the daemon counted (Markdown hid one): the last shown one is active.
    expect(nthMatch('Zebra and zebra', 'zebra', false, 5)).toBe(10)
  })
})

// A thread of `turns` turns: a prompt and an answer each, with sequence numbers in order.
const at = '2026-11-29T00:00:00Z'
function entries(from: number, to: number): TranscriptEntry[] {
  const rows: TranscriptEntry[] = []
  for (let turn = from; turn < to; turn++) {
    rows.push({ role: 'user', id: `u${turn}`, turn_id: `t${turn}`, seq: turn * 10 + 1, message: { parts: [{ type: 'text', text: `Prompt ${turn}` }] }, at } as TranscriptEntry)
    rows.push({ role: 'assistant', id: `a${turn}`, turn_id: `t${turn}`, seq: turn * 10 + 2, origin: { kind: 'root' }, segment: 0, text: `Answer ${turn} zebra`, at, complete: true } as TranscriptEntry)
    rows.push({ role: 'turn_summary', turn_id: `t${turn}`, seq: turn * 10 + 3, stop_reason: 'completed', usage: {}, duration_ms: 1000, terminal_message_id: `a${turn}`, at } as unknown as TranscriptEntry)
  }
  return rows
}
const page = (from: number, to: number, nextBefore: number | null): ThreadsGetResult => ({
  thread: { id: 'thread', last_seq: 200 } as never, transcript: entries(from, to), pending_approvals: [], next_before_seq: nextBefore ?? undefined,
} as unknown as ThreadsGetResult)

test('ASCII hits preserve offsets, case rules and non-overlapping matches', () => {
  expect(findRanges('aAaaa\r\nAA', 'AA', false)).toEqual([[0, 2], [2, 4], [7, 9]])
  expect(findRanges('aAaaa\r\nAA', 'AA', true)).toEqual([[7, 9]])
  expect(findRanges('a\r\nb', '\r', false)).toEqual([])
  expect(findRanges('abc', '', true)).toEqual([])
  // Even an ASCII haystack can match a Unicode query after normalization.
  expect(findRanges('K', 'K', true)).toEqual([[0, 1]])
})

test('one answer target follows edits, changed queries and repeated matches', () => {
  const target = targetOf([hit(1, 'message', 0)], 0, 1)!
  expect(answerMatch(target, 'abc abc', 'abc')).toBe(0)
  expect(answerMatch(target, 'abc abc', 'abc')).toBe(0)
  expect(answerMatch(target, 'abc abc', 'bc')).toBe(1)
  expect(answerMatch(target, 'xabc abc', 'bc')).toBe(2)
  target.occurrence = 1
  expect(answerMatch(target, 'xabc abc', 'bc')).toBe(6)
})

test('Blood jumps to non-overlapping ASCII matches and defers ambiguous edges', () => {
  const text = 'aAaAa ABC\r\n' + '.'.repeat(8192) + 'aBc'
  expect(bloodMatch(text, 'AA', 1)).toBe(2)
  expect(bloodMatch(text, 'ABC', 9)).toBe(text.length - 3)
  expect(bloodMatch(text, 'absent', 0)).toBe(-1)
  expect(nthMatch(text, 'ABC', true, 9)).toBe(6)
  expect(nthMatch(text, '\r', false, 0)).toBe(-1)
  expect(bloodMatch(text + '\u0301', 'abc', 1)).toBeUndefined()
  expect(nthMatch(text + '\u0301', 'abc', false, 1)).toBe(6)
  expect(nthMatch('K' + text, 'k', false, 0)).toBe(0)
  expect(bloodMatch('a'.repeat(262144), 'a', 2)).toBeUndefined()
  expect(nthMatch('a'.repeat(262144), 'a', false, 2)).toBe(2)
})

test('Unicode jumps across a newline keep grapheme boundaries and the last visible hit', () => {
  const text = 'café' + '.'.repeat(4096) + '\n\u0301cafe\u0301\r\n' + '.'.repeat(4096) + '\n👍🏽 café'
  for (const query of ['\u0301', 'CAFÉ', '👍', 'fa', 'café']) {
    const hits = findRanges(text, query, false)
    for (const n of [0, 1, 8]) expect(nthMatch(text, query, false, n)).toBe(hits[Math.min(n, hits.length - 1)]?.[0] ?? -1)
  }
})

describe('composed and decomposed spellings', () => {
  test('either spelling of the query finds both spellings in the text, whole', () => {
    const text = 'café cafe\u0301 CAFÉ'
    // UTF-16 offsets: the decomposed spelling is one unit longer than the composed one.
    expect(findRanges(text, 'café', false)).toEqual([[0, 4], [5, 10], [11, 15]])
    expect(findRanges(text, 'cafe\u0301', false)).toEqual([[0, 4], [5, 10], [11, 15]])
    expect(findRanges(text, 'café', true)).toEqual([[0, 4], [5, 10]])
    expect(nthMatch(text, 'cafe\u0301', false, 1)).toBe(5)
    expect(matchesBefore(text, 'café', false, 11)).toBe(2)
  })

  test('a query never matches the first part of a longer character', () => {
    expect(findRanges('ế e\u0302\u0301', 'ê', false)).toEqual([])
    expect(findRanges('café cafe\u0301', 'e', false)).toEqual([])
    expect(findRanges('각', '가', false)).toEqual([])
    expect(findRanges('\u1100\u1161\u11a8', '\u1100\u1161', false)).toEqual([])
    expect(findRanges('가', '\u1100\u1161', false)).toEqual([[0, 1]])
    expect(findRanges('\u1100\u1161\u11a8', '각', false)).toEqual([[0, 3]])
  })
  test('a highlight range widens to the whole grapheme cluster, match count unchanged', () => {
    // क़ि is one cluster: matching क़ must not leave the vowel sign ि outside.
    expect(findRanges('क़िताब', 'क़', false)).toEqual([[0, 3]])
    // A base emoji query covers its skin-tone modifier; a flag and a
    // zero-width-joiner family highlight whole, never half.
    expect(findRanges('👍🏽 ok 👍🏽', '👍', false)).toEqual([[0, 4], [8, 12]])
    expect(findRanges('🇮🇳 flag', '🇮', false)).toEqual([[0, 4]])
    expect(findRanges('👨‍👩‍👧‍👦 family', '👨', false)).toEqual([[0, 11]])
    expect(nthMatch('x 👍🏽', '👍', false, 0)).toBe(2)
  })
})

describe('jumping to a match in unloaded history', () => {
  test('older pages come in one at a time until the block is loaded, and loaded turns keep their identity', async () => {
    let state: ThreadState = { ...seedFromGet(page(7, 10, 71)), nextBeforeSeq: 71 }
    const group = createTurnGrouper()
    const before = group(state.blocks)
    let pages = 0
    const loadEarlier = async () => {
      // Two turns per page, as `loadEarlier` folds a `threads.get` page with `prependThreadHistory`.
      const cursor = state.nextBeforeSeq!, to = Math.floor(cursor / 10), from = Math.max(0, to - 2)
      state = { ...prependThreadHistory(state, page(from, to, from > 0 ? from * 10 + 1 : null), []), nextBeforeSeq: from > 0 ? from * 10 + 1 : null }
      pages++
    }
    const target = { seq: 12 }
    const used = await pageInTarget(target, { blocks: () => state.blocks, hasEarlier: () => state.nextBeforeSeq != null, loadEarlier, cancelled: () => false })
    expect(used).toBe(3)
    expect(pages).toBe(3)
    expect(state.blocks.some((block) => block.seq === 12)).toBe(true)
    expect(state.nextBeforeSeq).not.toBeNull()
    // The turns that were already on screen are the same objects: their rows keep their keys and do not remount.
    const after = group(state.blocks)
    for (const turn of before) expect(after.find((other) => other.turnId === turn.turnId)).toBe(turn)
    // The row to reveal is the answer piece of turn 1.
    const rows: FindRowInfo[] = after.flatMap((turn) => [{ turn, main: true }, ...(turn.answer ? [{ turn, answer: { start: 0, end: turn.answer.text.length, partKey: 'p' } }] : [])])
    const index = findRowIndex(rows, { seq: 12, part: 'message', itemId: 'a1', occurrence: 0, generation: 1 }, 'zebra').index
    expect(rows[index]).toMatchObject({ answer: { partKey: 'p' } })
    expect(rows[index]!.turn.turnId).toBe('t1')
  })

  test('a page that brings nothing ends the walk', async () => {
    const state = { ...emptyThreadState(), blocks: seedFromGet(page(5, 6, 51)).blocks }
    let calls = 0
    const used = await pageInTarget({ seq: 2 }, { blocks: () => state.blocks, hasEarlier: () => true, loadEarlier: async () => { calls++ }, cancelled: () => false })
    expect(used).toBe(1)
    expect(calls).toBe(1)
  })
})

const press = (key: string, modifiers: Partial<NonNullable<EventPayload['modifiers']>>) => onFindKey({ key, modifiers: { cmd: false, ctrl: false, alt: false, shift: false, ...modifiers } } as unknown as EventPayload)

describe('date range and honest counts', () => {
  test('inclusive days become a half-open daemon range; impossible days and reversed ranges refuse', () => {
    const range = findRange('2026-12-01', '2026-12-02')!
    expect(new Date(range.from_at!).getDate()).toBe(1)
    expect(new Date(range.to_at!).getDate()).toBe(3)
    expect(findRange('', '2026-12-02')!.from_at).toBeUndefined()
    expect(findRange('2026-02-30', '')).toBeNull()
    expect(findRange('2026-12-03', '2026-12-02')).toBeNull()
    expect(findDay('2026-2-3')).toBeNull()
  })

  test('the count uses the whole-history total, and a date-only search counts too', () => {
    const base = { query: 'zebra', from: '', to: '', searchedKey: findKey('zebra', '', ''), status: 'done' as const, hits: [hit(1, 'message', 0)], hitsOffset: 0, truncated: true, total: 1234, index: 0, failure: null }
    expect(findCount(base)).toBe('1 of 1234')
    expect(findCount({ ...base, total: null })).toBe('1 of 1+')
    expect(findCount({ ...base, query: '', from: '2026-12-01', searchedKey: findKey('', '2026-12-01', ''), total: 40 })).toBe('1 of 40')
    expect(findCount({ ...base, hits: [], total: 0, truncated: false })).toBe('No results')
    expect(findCount({ ...base, hits: [], total: null, status: 'searching', searchedKey: '' })).toBe('Searching…')
  })
})

describe('⌘F', () => {
  let restore: (() => void) | null = null
  beforeEach(() => {
    restore = setKeyPlatform('darwin')
    resetAllBindings()
    setNav({ page: 'home', settingsOpen: false, paletteOpen: false })
    set({ selectedId: 'thread-1' })
  })
  afterEach(() => {
    restore?.(); restore = null
    resetAllBindings()
    closeFind(getFocusedPaneId())
    while (terminalHasFocus()) noteTerminalFocus(false)
    while (editorHasFocus()) noteEditorFocus(false)
  })

  test('opens find on the focused thread', () => {
    expect(press('f', { cmd: true })).toBe(true)
    expect(getFind(getFocusedPaneId())?.threadId).toBe('thread-1')
  })

  test('the output viewer takes Find only while open', () => {
    let opened = false
    const close = registerOutputFind(() => { opened = true })
    try {
      expect(press('f', { cmd: true })).toBe(true)
      expect(opened).toBe(true)
      expect(getFind(getFocusedPaneId())).toBeNull()
    } finally { close() }
    expect(press('f', { cmd: true })).toBe(true)
    expect(getFind(getFocusedPaneId())?.threadId).toBe('thread-1')
  })

  test('a focused terminal or file editor keeps its own ⌘F and ⌘G', () => {
    noteTerminalFocus(true)
    expect(press('f', { cmd: true })).toBe(false)
    noteTerminalFocus(false)
    noteEditorFocus(true)
    expect(press('f', { cmd: true })).toBe(false)
    expect(getFind(getFocusedPaneId())).toBeNull()
    noteEditorFocus(false)
    press('f', { cmd: true })
    noteEditorFocus(true)
    expect(press('g', { cmd: true })).toBe(false)
  })

  test('Ctrl+F off macOS, and ⌃F on macOS is not find', () => {
    expect(press('f', { ctrl: true })).toBe(false)
    restore?.()
    restore = setKeyPlatform('linux')
    expect(press('f', { ctrl: true })).toBe(true)
  })

  test('a recorded chord moves find, unassign stops it', () => {
    setCommandBinding('find-in-thread', 'alt+f')
    expect(press('f', { cmd: true })).toBe(false)
    expect(getFind(getFocusedPaneId())).toBeNull()
    expect(press('f', { alt: true })).toBe(true)
    expect(getFind(getFocusedPaneId())?.threadId).toBe('thread-1')
    closeFind(getFocusedPaneId())
    setCommandBinding('find-in-thread', null)
    expect(press('f', { alt: true })).toBe(false)
    expect(getFind(getFocusedPaneId())).toBeNull()
  })

  test('a focused terminal keeps the shipped chord; a recorded chord reaches the app, an editor keeps its own either way', () => {
    noteTerminalFocus(true)
    expect(press('f', { cmd: true })).toBe(false)
    setCommandBinding('find-in-thread', 'alt+f')
    expect(press('f', { alt: true })).toBe(true)
    expect(getFind(getFocusedPaneId())?.threadId).toBe('thread-1')
    closeFind(getFocusedPaneId())
    noteTerminalFocus(false)
    noteEditorFocus(true)
    expect(press('f', { alt: true })).toBe(false)
    expect(getFind(getFocusedPaneId())).toBeNull()
  })
})

describe('opening a cross-thread search hit (#734)', () => {
  test('only a message hit carries a jump target', () => {
    expect(searchJumpTarget({ matched_seq: 42, matched_item_id: 'm1' }, ' zebra ')).toEqual({ query: 'zebra', matchedSeq: 42, matchedItemId: 'm1' })
    expect(searchJumpTarget({}, 'zebra')).toBeNull()
    expect(searchJumpTarget({ matched_seq: 42 }, 'zebra')).toBeNull()
    expect(searchJumpTarget({ matched_seq: 42, matched_item_id: 'm1' }, '  ')).toBeNull()
  })

  test('the jump resolves to the first match in the matched message, not reasoning or another message', () => {
    const hits = [
      { ...hit(9, 'reasoning', 0), item_id: 'm1' },
      { ...hit(9, 'message', 3), item_id: 'other' },
      { ...hit(12, 'message', 5), item_id: 'm1' },
      { ...hit(12, 'message', 40), item_id: 'm1' },
    ]
    expect(resolveSearchHit(hits, { matchedItemId: 'm1' })).toBe(2)
    expect(resolveSearchHit(hits, { matchedItemId: 'gone' })).toBe(-1)
  })

  test('a find page says whether the matched message is earlier, later, or in its span', () => {
    const hits = [hit(10, 'message', 0), hit(20, 'message', 0)]
    expect(searchHitPageDirection(hits, 30)).toBe('later')
    expect(searchHitPageDirection(hits, 5)).toBe('earlier')
    expect(searchHitPageDirection(hits, 15)).toBe('here')
    expect(searchHitPageDirection([], 15)).toBe('here')
  })

  test('the count names the rank inside a jump window', () => {
    const base = { query: 'zebra', from: '', to: '', searchedKey: findKey('zebra', '', ''), status: 'done' as const, hits: [hit(90, 'message', 0)], hitsOffset: 1233, truncated: false, total: 1234, index: 0, failure: null }
    expect(findCount(base)).toBe('1234 of 1234')
  })
})
