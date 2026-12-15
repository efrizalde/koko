import { expect, test } from 'bun:test'
import { COMMAND_MIN_MS, QUIET_MS, SUSTAINED_BYTES, SUSTAINED_MS, TerminalAttention, terminalMarker, terminalNoticeText } from './attention.ts'

const NONE = new Set<string>()

test('a short shell command never announces, and settles the quiet rule too', () => {
  const attention = new TerminalAttention()
  // A minute of output, then the shell reports the command took five seconds.
  for (let at = 0; at <= 60_000; at += 1000) attention.output('t', 100, at)
  expect(attention.commandFinished('t', 0, 5_000)).toBeNull()
  expect(attention.tick(60_000 + QUIET_MS, NONE)).toEqual([])
  expect(attention.unseenFor('t')).toBeUndefined()
})

test('a long shell command announces once, with its exit code, until viewed', () => {
  const attention = new TerminalAttention()
  const notice = attention.commandFinished('t', 2, COMMAND_MIN_MS)
  expect(notice).toMatchObject({ kind: 'command', outcome: 'failed', exitCode: 2 })
  expect(terminalNoticeText(notice!, 'build')).toEqual({ title: 'build', body: 'Command failed with exit code 2.' })
  expect(attention.unseenFor('t')).toEqual({ outcome: 'failed', exitCode: 2 })
  expect(terminalMarker('failed')).toBe('Failed')
  attention.viewed('t')
  expect(attention.unseenFor('t')).toBeUndefined()
  expect(attention.commandFinished('t', 0, COMMAND_MIN_MS)).toMatchObject({ outcome: 'done' })
  expect(terminalNoticeText(attention.exited('u', 0), 'zsh').body).toBe('Finished.')
})

test('sustained output gone quiet announces once per episode', () => {
  const attention = new TerminalAttention()
  for (let at = 0; at <= SUSTAINED_MS; at += 1000) attention.output('t', 100, at)
  expect(attention.tick(SUSTAINED_MS + QUIET_MS - 1, NONE)).toEqual([])
  const notices = attention.tick(SUSTAINED_MS + QUIET_MS, NONE)
  expect(notices).toHaveLength(1)
  expect(notices[0]).toMatchObject({ kind: 'quiet', outcome: 'idle' })
  expect(terminalNoticeText(notices[0]!, 'server').body).toBe('Output stopped. It may have finished.')
  // Once per episode: the next tick is silent, and fresh output must
  // sustain all over again before it can speak.
  expect(attention.tick(SUSTAINED_MS + QUIET_MS * 2, NONE)).toEqual([])
  attention.output('t', 10_000, SUSTAINED_MS + QUIET_MS * 2)
  expect(attention.tick(SUSTAINED_MS + QUIET_MS * 3, NONE)).toEqual([])
})

test('short commands, sparse logs, and ticking prompts stay silent', () => {
  const attention = new TerminalAttention()
  // `ls` with a lot of output, over in two seconds.
  attention.output('ls', 50_000, 0)
  attention.output('ls', 50_000, 2_000)
  // A server that logs one line every fifteen seconds, forever.
  for (let at = 0; at <= 120_000; at += 15_000) attention.output('log', 200, at)
  // A prompt clock redrawing a few bytes a second for a minute.
  for (let at = 0; at <= 60_000; at += 1000) attention.output('clock', 4, at)
  expect(SUSTAINED_BYTES).toBeGreaterThan(4 * 61)
  expect(attention.tick(120_000 + QUIET_MS, NONE)).toEqual([])
})

test('a chatty program that never goes quiet never announces', () => {
  const attention = new TerminalAttention()
  for (let at = 0; at <= 600_000; at += 1000) {
    attention.output('server', 500, at)
    expect(attention.tick(at, NONE)).toEqual([])
  }
})

test('the terminal being viewed settles silently and clears its marker', () => {
  const attention = new TerminalAttention()
  for (let at = 0; at <= SUSTAINED_MS; at += 1000) attention.output('t', 100, at)
  expect(attention.tick(SUSTAINED_MS + QUIET_MS, new Set(['t']))).toEqual([])
  expect(attention.unseenFor('t')).toBeUndefined()
  // A marker from an earlier finish clears on view, and only then.
  attention.exited('t', 1)
  expect(attention.unseenFor('t')?.outcome).toBe('failed')
  attention.viewed('t')
  expect(attention.unseenFor('t')).toBeUndefined()
})

test('forgetting a closed tab drops its marker and episode', () => {
  const attention = new TerminalAttention()
  attention.exited('gone', 0)
  attention.output('kept', 100, 0)
  attention.retain(new Set(['kept']))
  expect(attention.unseenFor('gone')).toBeUndefined()
  attention.forget('kept')
  expect(attention.tick(QUIET_MS, NONE)).toEqual([])
})
