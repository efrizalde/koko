import { expect, test } from 'bun:test'
import type { Block } from '../../../../packages/koko-client/src/transcript.ts'
import type { DelegationStatus, RuntimeTask, Thread } from '../../../../packages/koko-client/src/types.ts'
import { lineageThreads } from './lineage.ts'
import { agentState, agentWorkflow } from './workflow.ts'

const at = '2026-10-01T00:00:00Z'
function delegated(id: string, status: DelegationStatus, parent = 'owner'): Thread {
  return {
    id, title: id, project_id: 'project', parent_thread_id: parent, provider: { kind: 'claude-code', instance: 'default' },
    permission_mode: 'supervised', status: 'idle', cwd: '/', pinned: false, created_at: at, updated_at: at, last_seq: 0,
    delegation: { task_id: `task-${id}`, operation_id: `op-${id}`, parent_thread_id: parent, depth: 1, role: 'review', workspace: 'shared', status, started_at: at },
  }
}
function runtime(id: string, fields: Partial<RuntimeTask> = {}): RuntimeTask {
  return {
    id, title: id, thread_id: 'owner', origin_turn_id: 'turn', started_seq: 1, updated_seq: 2, started_at: at, updated_at: at,
    kind: 'agent', status: 'running', backgrounded: false, stats: {}, capabilities: { stop: true, background: true }, ...fields,
  }
}
function tool(id: string, name: string, input: unknown, output: unknown = null): Extract<Block, { kind: 'tool' }> {
  return { kind: 'tool', id, turnId: 'turn', at, seq: 1, origin: { kind: 'root' }, call: { id, name, input }, stream: '', output, isError: false, complete: !!output }
}

test('launch groups follow transcript boundaries, not simultaneous start times or matching roles', () => {
  const review = delegated('review', 'running')
  const workflow = agentWorkflow('owner', [review, delegated('fix', 'completed'), delegated('audit', 'failed'), delegated('child', 'cancelled', 'review')], [], [
    tool('first', 'koko_agent_delegate', {}, { task_id: 'task-fix', thread_id: 'fix' }),
    tool('second', 'mcp__koko__koko_agent_delegate', { request_key: 'op-review' }),
    tool('wait', 'koko_agent_wait', { task_ids: ['task-review', 'task-fix'] }),
    tool('third', 'koko_agent_delegate', { operation_id: 'op-audit' }),
  ])
  expect(workflow.launches.map(group => group.map(agent => agent.title))).toEqual([['fix', 'review'], ['audit'], ['child']])
  expect(workflow.launches[0]?.[1]?.waitedOn).toBe(true)
  expect(workflow.launches[0]?.[0]?.waitedOn).toBeUndefined()
  expect(workflow.launches[2]?.[0]?.parent).toBe('review')
  expect(workflow).toMatchObject({ total: 4, done: 1, stopped: 1, failed: 1 })
})

test('a completed wait, including a timeout, is not an active dependency', () => {
  const agent = delegated('test', 'running')
  const launch = tool('start', 'koko_agent_delegate', { operation_id: 'op-test', mode: 'wait' })
  expect(agentWorkflow('owner', [agent], [], [launch]).launches[0]?.[0]?.waitedOn).toBe(true)
  const wait = tool('wait', 'koko_agent_wait', { task_ids: ['task-test'] }, { wait_timed_out: true })
  expect(agentWorkflow('owner', [agent], [], [{ ...launch, complete: true }, wait]).launches[0]?.[0]?.waitedOn).toBeUndefined()
})

test('runtime mirrors count once per owner, keep native parent links and follow newer lifecycle events', () => {
  const mirror: Thread = {
    ...delegated('mirror', 'running'), delegation: null,
    subagent: { task_id: 'a', root_thread_id: 'owner', parent_turn_id: 'turn', started_at: at, status: 'running' },
  }
  const nested: Thread = { ...mirror, id: 'nested', parent_thread_id: 'other', subagent: { ...mirror.subagent!, root_thread_id: 'other' } }
  const tasks = [runtime('a', { status: 'completed', updated_at: '2026-10-01T00:00:03Z' }), runtime('b', { status: 'waiting', parent_id: 'a' })]
  const { launches, done, total } = agentWorkflow('owner', [mirror, nested, delegated('other', 'running')], tasks, [])
  expect(total).toBe(4)
  expect(done).toBe(1)
  expect(agentState(launches[0]![0]!)).toMatchObject({ word: 'Done', canStop: false })
  expect(launches[3]![0]!.parent).toBe('mirror')
  expect(agentState(launches[3]![0]!)).toMatchObject({ word: 'Waiting', canStop: true })
})

test('provider tasks with matching tool calls form one launch and obey stop capabilities', () => {
  const tasks = [runtime('a', { tool_call_id: 'one', capabilities: { stop: false, background: true } }), runtime('b', { tool_call_id: 'two', status: 'stopping' })]
  const { launches } = agentWorkflow('owner', [], tasks, [tool('one', 'Agent', {}), tool('two', 'Agent', {})])
  expect(launches.map(group => group.map(agent => agent.title))).toEqual([['a', 'b']])
  expect(agentState(launches[0]![0]!).canStop).toBe(false)
  expect(agentState(launches[0]![1]!)).toMatchObject({ word: 'Stopping', canStop: false })
  expect(agentState({ thread: { ...delegated('review', 'running'), status: 'awaiting-approval' } }, 'question')).toMatchObject({ word: 'Needs input', canStop: true })
})

test('unrelated or archived threads, processes, monitors and tasks left over after a thread switch stay out', () => {
  const { agents } = lineageThreads([delegated('sibling', 'running', 'elsewhere'), { ...delegated('gone', 'running'), status: 'archived' }, delegated('hidden', 'running', 'gone')], 'owner')
  const tasks = [runtime('p', { kind: 'process' }), runtime('m', { kind: 'monitor' }), runtime('a', { thread_id: 'elsewhere' })]
  expect(agentWorkflow('owner', agents, tasks, []).launches).toEqual([])
})

test('truncated turns do not join distinct launches or assign a general wait to specific children', () => {
  const first = tool('first', 'koko_agent_delegate', { operation_id: 'op-first' })
  const next = { ...tool('next', 'koko_agent_delegate', { operation_id: 'op-next' }), turnId: 'next-turn' }
  const wait = tool('wait', 'koko_agent_wait', {})
  const { launches, waitingForAgents } = agentWorkflow('owner', [delegated('first', 'running'), delegated('next', 'running')], [], [first, next, wait])
  expect(launches.map(group => group.map(agent => agent.id))).toEqual([['first'], ['next']])
  expect(waitingForAgents).toBe(true)
  expect(launches.flat().some(agent => agent.waitedOn)).toBe(false)
})
