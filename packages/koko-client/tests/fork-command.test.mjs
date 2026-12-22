import assert from 'node:assert/strict';
import { test } from 'node:test';
import { forkDraftRefusal, lastReplyFork } from '../src/forkCommand.ts';

const AT = '2026-09-03T00:00:00Z';
let seq = 0;
const user = (turnId) => ({ kind: 'user', id: `u-${turnId}`, turnId, at: AT, seq: ++seq, message: { parts: [{ type: 'text', text: 'hi' }] } });
const answer = (turnId) => ({
  kind: 'assistant', id: `a-${turnId}`, turnId, at: AT, seq: ++seq,
  origin: { kind: 'root' }, messageId: `m-${turnId}`, segment: 0,
  text: 'done', thinking: '', complete: true,
});
const end = (turnId, error = null) => ({
  kind: 'turn_end', id: `e-${turnId}-${seq}`, turnId, at: AT, seq: ++seq,
  stopReason: error ? 'error' : 'completed',
  usage: { input_tokens: 0, output_tokens: 0, cache_read_tokens: 0, cache_write_tokens: 0 },
  costUsd: null, durationMs: 5, terminalMessageId: `m-${turnId}`, error,
});
const settled = (turnId) => [user(turnId), answer(turnId), end(turnId)];

test('forks from the last completed reply', () => {
  assert.deepEqual(lastReplyFork([...settled('t1'), ...settled('t2')]), { turnId: 't2' });
});

test('never falls back to an older reply', () => {
  const running = lastReplyFork([...settled('t1'), user('t2')]);
  assert.match(running.reason, /still being written/);
  const failed = lastReplyFork([...settled('t1'), user('t2'), end('t2', 'boom')]);
  assert.match(failed.reason, /failed/);
});

test('no reply, no answer, and helper threads explain themselves', () => {
  assert.match(lastReplyFork([]).reason, /no reply/);
  assert.match(lastReplyFork([user('t1'), end('t1')]).reason, /no finished answer/);
  assert.match(lastReplyFork(settled('t1'), { subagent: true }).reason, /Helper threads/);
});

test('menu fork refuses while the draft holds attachments or quotes', () => {
  assert.match(forkDraftRefusal({ attachments: 1, quotes: 0 }), /attachments/);
  assert.match(forkDraftRefusal({ attachments: 0, quotes: 2 }), /quotes/);
  assert.match(forkDraftRefusal({ attachments: 1, quotes: 1 }), /attachments and quotes/);
  assert.equal(forkDraftRefusal({ attachments: 0, quotes: 0 }), null);
});
