import { describe, expect, test } from 'bun:test'
import type { Block } from '../../../../packages/koko-client/src/transcript.ts'
import type { JsonValue, Pal, RuntimeTask, Thread } from '../../../../packages/koko-client/src/types.ts'
import { extractPalTurnActions, resolvePalThreadActionTarget, type PalThreadAction } from './turnActions.ts'

function makePal(id: string, name: string, canonicalThreadId: string, extraThreads: string[] = []): Pal {
  return {
    id,
    version: 1,
    status: 'active',
    built_in: false,
    pinned: false,
    hidden: false,
    canonical_thread_id: canonicalThreadId,
    thread_ids: [canonicalThreadId, ...extraThreads],
    home_dir: `/pals/${id}`,
    created_at: '2026-01-01T00:00:00Z',
    updated_at: '2026-01-01T00:00:00Z',
    profile: {
      name,
      description: '',
      avatar: { kind: 'initial' },
    },
    model: null,
    capabilities: {},
  } as unknown as Pal
}

function toolBlock(
  id: string,
  name: string,
  input: JsonValue,
  opts: { output?: JsonValue | null; complete?: boolean; isError?: boolean } = {},
): Block {
  return {
    kind: 'tool',
    id,
    turnId: 'turn-1',
    at: '2026-01-01T00:00:00Z',
    seq: 1,
    origin: { kind: 'root' },
    call: { id, name, input },
    stream: '',
    output: opts.output ?? null,
    isError: opts.isError ?? false,
    complete: opts.complete ?? true,
  }
}

function taskBlock(callId: string, overrides: Partial<RuntimeTask>): Block {
  return {
    kind: 'runtime_task',
    id: `task-${callId}`,
    turnId: 'turn-1',
    at: '2026-01-01T00:00:00Z',
    seq: 2,
    task: {
      id: `rt-${callId}`,
      thread_id: 'pal-self-thread',
      origin_turn_id: 'turn-1',
      started_seq: 1,
      updated_seq: 2,
      kind: 'agent',
      status: 'running',
      title: 'Background worker',
      tool_call_id: callId,
      backgrounded: true,
      stats: { tool_calls: 0, elapsed_ms: 0 },
      capabilities: { can_cancel: true },
      ...overrides,
    } as RuntimeTask,
  }
}

const selfPal = makePal('pal-riri', 'Riri', 't-riri')
const scoutPal = makePal('pal-scout', 'Scout', 't-scout', ['t-scout-side'])
const pals = [selfPal, scoutPal]

describe('extractPalTurnActions', () => {
  test('ignores raw coding, shell, search, and memory tools', () => {
    const work: Block[] = [
      toolBlock('c1', 'Read', { file_path: 'src/app.ts' }),
      toolBlock('c2', 'Bash', { command: 'ls -la' }),
      toolBlock('c3', 'Grep', { pattern: 'foo' }),
      toolBlock('c4', 'koko_memory', { action: 'save', title: 'Pref' }),
      toolBlock('c5', 'mcp__koko__koko_memory_read', { name: 'notes' }),
    ]
    expect(extractPalTurnActions(work, pals, selfPal.id)).toEqual([])
  })

  test('detects Pal-to-Pal relay via canonical and side threads (and namespaced tool name)', () => {
    const work: Block[] = [
      toolBlock(
        'relay-1',
        'mcp__koko__koko_thread_send',
        { thread_id: 't-scout', message: 'Check the latest CI failures and summarize the root cause.' },
        { output: { message_id: 'm1', state: 'answered', reply: { message_id: 'm2', from_thread_id: 't-scout', body: 'Two snapshot tests timed out on Windows.' } } },
      ),
      toolBlock(
        'relay-2',
        'koko_thread_send',
        { thread_id: 't-scout-side', text: 'Follow up on the timeout' },
        { complete: false },
      ),
    ]
    const actions = extractPalTurnActions(work, pals, selfPal.id)
    expect(actions).toEqual([
      {
        kind: 'pal_relay',
        callId: 'relay-1',
        targetPalId: 'pal-scout',
        targetPalName: 'Scout',
        targetThreadId: 't-scout',
        messagePreview: 'Check the latest CI failures and summarize the root cause.',
        replyPreview: 'Two snapshot tests timed out on Windows.',
        status: 'sent',
      },
      {
        kind: 'pal_relay',
        callId: 'relay-2',
        targetPalId: 'pal-scout',
        targetPalName: 'Scout',
        targetThreadId: 't-scout-side',
        messagePreview: 'Follow up on the timeout',
        status: 'sending',
      },
    ])
  })

  test('does not classify send to selfPal as pal_relay', () => {
    const work: Block[] = [
      toolBlock('self-send', 'koko_thread_send', { thread_id: 't-riri', body: 'Note to self' }),
    ]
    const actions = extractPalTurnActions(work, pals, selfPal.id)
    expect(actions).toEqual([
      {
        kind: 'thread_action',
        callId: 'self-send',
        action: 'messaged',
        threadId: 't-riri',
        summary: 'Note to self',
        status: 'done',
      },
    ])
  })

  test('extracts failed Pal relay without reply preview', () => {
    const work: Block[] = [
      toolBlock(
        'relay-fail',
        'koko_thread_send',
        { thread_id: 't-scout', prompt: 'Ping?' },
        { complete: true, isError: true, output: { reply: 'Should be ignored' } },
      ),
    ]
    expect(extractPalTurnActions(work, pals, selfPal.id)).toEqual([
      {
        kind: 'pal_relay',
        callId: 'relay-fail',
        targetPalId: 'pal-scout',
        targetPalName: 'Scout',
        targetThreadId: 't-scout',
        messagePreview: 'Ping?',
        status: 'failed',
      },
    ])
  })

  test('extracts delegation with title fallback, linked runtime task status, and thread id', () => {
    const work: Block[] = [
      toolBlock(
        'del-1',
        'koko_agent_delegate',
        { title: 'Audit auth flow', task: 'Review token refresh and session expiry handling.' },
        { output: { task_id: 'task-1', thread_id: 't-child-1', status: 'completed' } },
      ),
      toolBlock(
        'del-2',
        'mcp__koko__koko_agent_delegate',
        { goal: 'Fix flaky sidebar test\nCheck timing assumptions in test suite.' },
        { complete: false },
      ),
      taskBlock('del-2', { status: 'running', title: 'Fix flaky sidebar test' }),
    ]
    expect(extractPalTurnActions(work, pals, selfPal.id)).toEqual([
      {
        kind: 'thread_action',
        callId: 'del-1',
        action: 'started',
        threadId: 't-child-1',
        taskId: 'task-1',
        title: 'Audit auth flow',
        summary: 'Review token refresh and session expiry handling.',
        status: 'done',
      },
      {
        kind: 'thread_action',
        callId: 'del-2',
        action: 'started',
        title: 'Fix flaky sidebar test',
        summary: 'Fix flaky sidebar test Check timing assumptions in test suite.',
        status: 'running',
      },
    ])
  })

  test('extracts thread messaged, renamed, snoozed, stopped, archived, and deleted actions', () => {
    const work: Block[] = [
      toolBlock('m1', 'koko_thread_send', { thread_id: 't-other', body: 'Please rebase on main' }),
      toolBlock('r1', 'koko_thread_rename', { thread_id: 't-other', title: 'Release prep checklist' }),
      toolBlock('s1', 'koko_thread_snooze', { thread_id: 't-other', until: 'tomorrow 9am' }),
      toolBlock('i1', 'koko_thread_interrupt', { thread_id: 't-other' }),
      toolBlock('a1', 'koko_thread_archive', { thread_id: 't-other' }),
      toolBlock('d1', 'koko_thread_delete', { thread_id: 't-other' }, { isError: true }),
    ]
    expect(extractPalTurnActions(work, pals, selfPal.id)).toEqual([
      { kind: 'thread_action', callId: 'm1', action: 'messaged', threadId: 't-other', summary: 'Please rebase on main', status: 'done' },
      { kind: 'thread_action', callId: 'r1', action: 'renamed', threadId: 't-other', title: 'Release prep checklist', status: 'done' },
      { kind: 'thread_action', callId: 's1', action: 'snoozed', threadId: 't-other', summary: 'tomorrow 9am', status: 'done' },
      { kind: 'thread_action', callId: 'i1', action: 'stopped', threadId: 't-other', status: 'done' },
      { kind: 'thread_action', callId: 'a1', action: 'archived', threadId: 't-other', status: 'done' },
      { kind: 'thread_action', callId: 'd1', action: 'deleted', threadId: 't-other', status: 'failed' },
    ])
  })

  test('handles stringified JSON input/output and malformed JSON without throwing', () => {
    const work: Block[] = [
      toolBlock(
        'str-1',
        'koko_agent_delegate',
        JSON.stringify({ role: 'research', prompt: 'Investigate startup latency' }),
        { output: JSON.stringify({ thread_id: 't-lat', status: 'running' }) },
      ),
      toolBlock(
        'bad-1',
        'koko_thread_send',
        '{not valid json',
        { output: '{also broken' },
      ),
      toolBlock(
        'bad-2',
        'koko_thread_send',
        { thread_id: 't-scout', message: 'Long ' + 'word '.repeat(50) },
        { output: 'ok plain text' },
      ),
    ]
    const actions = extractPalTurnActions(work, pals, selfPal.id)
    expect(actions.length).toBe(3)
    expect(actions[0]).toEqual({
      kind: 'thread_action',
      callId: 'str-1',
      action: 'started',
      threadId: 't-lat',
      title: 'research',
      summary: 'Investigate startup latency',
      status: 'running',
    })
    expect(actions[1]).toEqual({
      kind: 'thread_action',
      callId: 'bad-1',
      action: 'messaged',
      status: 'done',
    })
    const relay = actions[2]!
    expect(relay.kind).toBe('pal_relay')
    if (relay.kind === 'pal_relay') {
      expect(relay.messagePreview.length).toBeLessThanOrEqual(140)
      expect(relay.messagePreview.endsWith('…')).toBe(true)
      expect(relay.replyPreview).toBe('ok plain text')
    }
  })

  test('a shortened preview keeps a character whole at the cut', () => {
    const preview = (message: string) => {
      const [action] = extractPalTurnActions([toolBlock('clip', 'koko_thread_send', { thread_id: 't-scout', message })], pals, selfPal.id)
      return action?.kind === 'pal_relay' ? action.messagePreview : ''
    }
    // A character at the cut goes whole or not at all, never half a glyph.
    expect(preview(`${'x'.repeat(138)}\u{1F680} launch it`)).toBe(`${'x'.repeat(138)}…`)
    expect(preview(`${'x'.repeat(137)}\u{1F1EE}\u{1F1E9} launch it`)).toBe(`${'x'.repeat(137)}…`)
    expect(preview(`${'x'.repeat(138)}e\u0301 launch it`)).toBe(`${'x'.repeat(138)}…`)
  })

  test('deduplicates repeated call ids', () => {
    const work: Block[] = [
      toolBlock('dup', 'koko_thread_rename', { thread_id: 't-1', name: 'First' }),
      toolBlock('dup', 'koko_thread_rename', { thread_id: 't-1', name: 'Second' }),
    ]
    const actions = extractPalTurnActions(work, pals, selfPal.id)
    expect(actions.length).toBe(1)
    expect(actions[0]).toMatchObject({ callId: 'dup', title: 'First' })
  })

  test('extracts taskId, operationId, and remote machineId from wrapped delegate output', () => {
    const work: Block[] = [
      toolBlock(
        'del-wrap',
        'mcp__koko__koko_agent_delegate',
        { task: 'Summarize MR 3107 thread', title: 'Summarize MR 3107 thread', operation_id: 'op-3107' },
        {
          output: {
            content: [
              {
                type: 'text',
                text: JSON.stringify({
                  task_id: 'task-3107',
                  thread_id: 't-child-3107',
                  title: 'Summarize MR 3107 thread',
                  status: 'running',
                  machine: { id: 'm-remote', name: 'Build box' },
                }),
              },
            ],
          },
        },
      ),
    ]
    expect(extractPalTurnActions(work, pals, selfPal.id)).toEqual([
      {
        kind: 'thread_action',
        callId: 'del-wrap',
        action: 'started',
        threadId: 't-child-3107',
        taskId: 'task-3107',
        operationId: 'op-3107',
        machineId: 'm-remote',
        title: 'Summarize MR 3107 thread',
        summary: 'Summarize MR 3107 thread',
        status: 'running',
      },
    ])
  })
})

function makeThread(id: string, overrides: Partial<Thread> = {}): Thread {
  return {
    id,
    title: 'Thread',
    status: 'running',
    updated_at: '2026-12-20T10:00:00Z',
    provider: { kind: 'claude-code' },
    ...overrides,
  } as unknown as Thread
}

describe('resolvePalThreadActionTarget', () => {
  test('matches delegated child thread by threadId, taskId, operationId, and title fallback', () => {
    const childByTask = makeThread('t-3107', {
      title: 'Summarize MR 3107 thread',
      parent_thread_id: 't-riri',
      delegation: { task_id: 'task-3107', operation_id: 'op-3107' } as Thread['delegation'],
    })
    const childByTitle = makeThread('t-3112', {
      title: 'Summarize MR 3112 thread',
      parent_thread_id: 't-riri',
      updated_at: '2026-12-20T10:05:00Z',
    })
    const topThread = makeThread('t-top', { title: 'Top-level thread' })
    const children = [childByTask, childByTitle]
    const threads = [topThread]

    const byId: PalThreadAction = { kind: 'thread_action', callId: 'a', action: 'started', threadId: 't-3107', status: 'running' }
    expect(resolvePalThreadActionTarget(byId, threads, children)?.id).toBe('t-3107')

    const byTask: PalThreadAction = { kind: 'thread_action', callId: 'b', action: 'started', taskId: 'task-3107', status: 'running' }
    expect(resolvePalThreadActionTarget(byTask, threads, children)?.id).toBe('t-3107')

    const byOp: PalThreadAction = { kind: 'thread_action', callId: 'c', action: 'started', operationId: 'op-3107', status: 'running' }
    expect(resolvePalThreadActionTarget(byOp, threads, children)?.id).toBe('t-3107')

    const byTitle: PalThreadAction = { kind: 'thread_action', callId: 'd', action: 'started', title: 'Summarize MR 3112 thread', status: 'running' }
    expect(resolvePalThreadActionTarget(byTitle, threads, children)?.id).toBe('t-3112')

    const byTop: PalThreadAction = { kind: 'thread_action', callId: 'e', action: 'messaged', threadId: 't-top', status: 'done' }
    expect(resolvePalThreadActionTarget(byTop, threads, children)?.id).toBe('t-top')
  })
})
