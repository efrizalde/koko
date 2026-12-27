import { describe, expect, test } from 'bun:test'
import { pinRowIndex, turnHoldsPin } from './pinJump.ts'
import type { MessagePin } from '../../../../packages/koko-client/src/types.ts'
import type { TurnGroup } from '../../../../packages/koko-client/src/transcript.ts'
import type { FindRowInfo } from '../find/jump.ts'

const pin = (message_id: string, role: MessagePin['role']): MessagePin => ({
  message_id, turn_id: 't1', seq: 5, role, preview: 'x', pinned_at: '2026-12-12T00:00:00Z',
})
const turn = (partial: Partial<TurnGroup>): TurnGroup => ({
  turnId: 't1', user: null, images: [], work: [], answer: null, liveTextId: null, liveThinkingId: null,
  approvals: [], end: null, reverted: null, discarded: false, rewound: false, running: false, ...partial,
} as TurnGroup)

describe('pin jump rows', () => {
  const withAnswer = turn({
    user: { kind: 'user', id: 'u1' } as TurnGroup['user'],
    answer: { kind: 'assistant', id: 'answer:a1', messageId: 'a1' } as TurnGroup['answer'],
  })
  const other = turn({ turnId: 't2', user: { kind: 'user', id: 'u2' } as TurnGroup['user'] })
  const rows: FindRowInfo[] = [
    { turn: withAnswer, main: true },
    { turn: withAnswer, answer: { start: 0, end: 10, partKey: 'p0' } },
    { turn: withAnswer, answer: { start: 10, end: 20, partKey: 'p1' } },
    { turn: other, main: true },
  ]

  test('a pinned prompt lands on its turn row', () => {
    expect(pinRowIndex(rows, pin('u1', 'user'))).toBe(0)
    expect(pinRowIndex(rows, pin('u2', 'user'))).toBe(3)
  })

  test('a pinned answer lands on its first piece', () => {
    expect(pinRowIndex(rows, pin('a1', 'assistant'))).toBe(1)
  })

  test('a saved excerpt seq lands on its turn, an answer seq on its first piece', () => {
    const seqTurn = turn({
      user: { kind: 'user', id: 'u1', seq: 3 } as TurnGroup['user'],
      answer: { kind: 'assistant', id: 'answer:a1', messageId: 'a1', seq: 5 } as TurnGroup['answer'],
    })
    const seqRows: FindRowInfo[] = [
      { turn: seqTurn, main: true },
      { turn: seqTurn, answer: { start: 0, end: 10, partKey: 'p0' } },
    ]
    expect(pinRowIndex(seqRows, { seq: 3 })).toBe(0)
    expect(pinRowIndex(seqRows, { seq: 5 })).toBe(1)
    expect(pinRowIndex(seqRows, { seq: 99 })).toBe(-1)
  })

  test('an unloaded pin has no row yet', () => {
    expect(pinRowIndex(rows, pin('gone', 'user'))).toBe(-1)
  })

  test('a mid-turn message in the work holds its pin', () => {
    const mid = turn({ work: [{ kind: 'user', id: 'u9' } as TurnGroup['work'][number]] })
    expect(turnHoldsPin(mid, 'u9')).toBe(true)
    expect(turnHoldsPin(mid, 'u1')).toBe(false)
  })
})
