import { expect, test } from 'bun:test'
import type { ThreadEvent } from '../../../../packages/koko-client/src/types.ts'
import { normalizeSpokenStatusLevel, TurnAnnouncer, type AnnounceContext, type SpokenStatusLevel } from './turnAnnounceModel.ts'

let seq = 0
const event = (payload: Record<string, unknown>): ThreadEvent =>
  ({ seq: ++seq, thread_id: 't1', at: new Date().toISOString(), ...payload }) as unknown as ThreadEvent
const open: AnnounceContext = { title: 'Fix login', background: false, silenced: false }
const background: AnnounceContext = { title: 'Fix login', background: true, silenced: false }
const at = (level: SpokenStatusLevel) => new TurnAnnouncer(() => level)
const message = (text: string) => event({ kind: 'assistant_message_completed', message_id: `m${seq}`, origin: { kind: 'root' }, text, thinking: 'secret reasoning' })
const tool = (name: string, input: unknown = {}) => event({ kind: 'tool_call_started', call: { id: `c${seq}`, name, input }, origin: { kind: 'root' } })

test('status speaks started, waiting, finished, and failed, and nothing else', () => {
  const a = at('status')
  expect(a.handle(event({ kind: 'turn_started' }), open)).toEqual(['Agent started.'])
  expect(a.handle(message('Working on it.'), open)).toEqual([])
  expect(a.handle(tool('Read', { file_path: '/tmp/x.ts' }), open)).toEqual([])
  expect(a.flushStep()).toBeNull()
  expect(a.handle(event({ kind: 'approval_requested' }), open)).toEqual(['Needs approval.'])
  expect(a.handle(event({ kind: 'user_input_requested' }), open)).toEqual(['Needs your input.'])
  expect(a.handle(event({ kind: 'turn_completed', stop_reason: 'completed' }), open)).toEqual(['Agent finished.'])
  expect(a.handle(event({ kind: 'turn_failed', error: 'boom' }), open)).toEqual(['Agent failed.'])
})

test('off speaks nothing and reasoning never speaks at any level', () => {
  for (const level of ['off', 'status', 'messages', 'everything'] as const) {
    const a = at(level)
    expect(a.handle(event({ kind: 'assistant_thinking_completed', message_id: 'm', origin: { kind: 'root' } }), open)).toEqual([])
    if (level === 'off') expect(a.handle(event({ kind: 'turn_started' }), open)).toEqual([])
  }
})

test('messages speaks intermediates once later work lands, never the final reply', () => {
  const a = at('messages')
  expect(a.handle(message('First finding.'), open)).toEqual([])
  expect(a.handle(tool('Read', { file_path: '/tmp/x.ts' }), open)).toEqual(['First finding.'])
  expect(a.handle(message('The final answer.'), open)).toEqual([])
  expect(a.handle(event({ kind: 'turn_completed', stop_reason: 'completed' }), open)).toEqual(['Agent finished.'])
})

test('everything coalesces rapid steps to the latest, and status supersedes a pending step', () => {
  const a = at('everything')
  a.handle(tool('Read', { file_path: '/tmp/a.ts' }), open)
  a.handle(tool('Read', { file_path: '/tmp/b.ts' }), open)
  const step = a.flushStep()
  expect(step).toContain('b.ts')
  expect(step).not.toContain('a.ts')
  expect(a.flushStep()).toBeNull()
  a.handle(tool('Read', { file_path: '/tmp/c.ts' }), open)
  expect(a.handle(event({ kind: 'approval_requested' }), open)).toEqual(['Needs approval.'])
  expect(a.flushStep()).toBeNull()
})

test('background threads are named, snoozed and archived stay silent', () => {
  const a = at('status')
  expect(a.handle(event({ kind: 'turn_completed', stop_reason: 'completed' }), background)).toEqual(['Fix login: Agent finished.'])
  expect(a.handle(event({ kind: 'approval_requested' }), { ...background, silenced: true })).toEqual([])
})

test('a quiet completion and an interrupted turn', () => {
  const a = at('status')
  expect(a.handle(event({ kind: 'turn_completed', stop_reason: 'completed', quiet: true }), open)).toEqual([])
  expect(a.handle(event({ kind: 'turn_completed', stop_reason: 'interrupted' }), open)).toEqual(['Agent stopped.'])
})

test('the level defaults to status and rejects unknown values', () => {
  expect(normalizeSpokenStatusLevel(undefined)).toBe('status')
  expect(normalizeSpokenStatusLevel('loud')).toBe('status')
  expect(normalizeSpokenStatusLevel('off')).toBe('off')
})

test('lowering the level mid-turn drops a held message instead of speaking it beside status', () => {
  let level: SpokenStatusLevel = 'messages'
  const a = new TurnAnnouncer(() => level)
  a.handle(message('First finding.'), open)
  level = 'status'
  expect(a.handle(event({ kind: 'approval_requested' }), open)).toEqual(['Needs approval.'])
  level = 'messages'
  expect(a.handle(event({ kind: 'user_input_requested' }), open)).toEqual(['Needs your input.'])
})

test('a step waiting when the level drops or its thread goes silent never speaks', () => {
  let level: SpokenStatusLevel = 'everything'
  const a = new TurnAnnouncer(() => level)
  a.handle(tool('Read', { file_path: '/tmp/a.ts' }), open)
  level = 'status'
  expect(a.flushStep()).toBeNull()
  level = 'everything'
  a.handle(tool('Read', { file_path: '/tmp/b.ts' }), open)
  a.handle(tool('Read', { file_path: '/tmp/c.ts' }), { ...open, silenced: true })
  expect(a.flushStep()).toBeNull()
  level = 'messages'
  a.handle(message('First finding.'), open)
  a.handle(event({ kind: 'approval_requested' }), { ...open, silenced: true })
  expect(a.handle(event({ kind: 'approval_requested' }), open)).toEqual(['Needs approval.'])
})
