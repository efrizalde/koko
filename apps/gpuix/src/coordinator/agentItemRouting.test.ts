// Agent item cards resolve their client from the thread's machine: reads tolerate an away machine,
// actions name it, and opening pins the owner for the notes/tasks stores.
import { afterAll, expect, mock, test } from 'bun:test'
import type { AgentNoteResult, AgentTaskResult } from '../../../../packages/koko-client/src/agentItemTools.ts'

const owners: Record<string, string | undefined> = { 'thread-b': 'machine-b', 'thread-a': undefined }
const live = new Set(['thread-a'])
const readClient = { tag: 'read' }
const actionClient = { tag: 'action' }
const pins: [string, string, string | undefined][] = []

const realState = { ...await import('../state.ts') }
const realFederated = { ...await import('../machines/federated.ts') }
mock.module('../state.ts', () => ({
  ...realState,
  machineOfThreadId: (id: string) => owners[id],
  threadClientOrNull: (id?: string) => (!id || live.has(id) ? readClient : null),
  requireThreadClient: (id?: string) => {
    if (id && !live.has(id) && id !== 'thread-a') throw new Error('Studio is offline. Try again when it reconnects.')
    return actionClient
  },
}))
mock.module('../machines/federated.ts', () => ({
  ...realFederated,
  pinForeignOwner: (kind: string, id: string, machineId: string | undefined) => { pins.push([kind, id, machineId]) },
}))
const { agentItemActionClient, agentItemReadClient, agentItemThreadId, pinAgentItemOwner } = await import('./agentItemRouting.ts')
afterAll(() => { mock.module('../state.ts', () => realState); mock.module('../machines/federated.ts', () => realFederated) })

const note: AgentNoteResult = { kind: 'note', action: 'created', id: 'note-1', title: 'Plan', scope: 'thread', projectId: null, threadId: 'thread-b', createdByThread: 'thread-b' }
const task: AgentTaskResult = { kind: 'task', action: 'created', id: 'task-1', key: 'TSK-1', title: 'Ship', status: 'todo', priority: 0, projectId: null, createdByThread: 'thread-b', criteriaDone: 0, criteriaTotal: 0, changes: [], more: 0 }

test('the rendering thread wins; the tool result names the thread otherwise', () => {
  expect(agentItemThreadId(note, 'thread-a')).toBe('thread-a')
  expect(agentItemThreadId(note)).toBe('thread-b')
  expect(agentItemThreadId(task)).toBe('thread-b')
  expect(agentItemThreadId({ ...task, createdByThread: null })).toBeUndefined()
})

test('reads return null while the owning machine is away, so the card keeps its tool result', () => {
  expect(agentItemReadClient('thread-b')).toBeNull()
  live.add('thread-b')
  expect(agentItemReadClient('thread-b')).toBe(readClient as never)
  expect(agentItemReadClient('thread-a')).toBe(readClient as never)
  // No thread named: the local client, exactly as single-machine cards behaved before.
  expect(agentItemReadClient(undefined)).toBe(readClient as never)
})

test('actions use the throwing client, naming the away machine', () => {
  live.delete('thread-b')
  expect(() => agentItemActionClient('thread-b')).toThrow('Studio is offline')
  expect(agentItemActionClient('thread-a')).toBe(actionClient as never)
})

test('pinning records the thread machine for the item kind', () => {
  pins.length = 0
  pinAgentItemOwner('note', 'note-1', 'thread-b')
  pinAgentItemOwner('task', 'task-1', 'thread-a')
  pinAgentItemOwner('task', 'task-2', undefined)
  expect(pins).toEqual([
    ['notes', 'note-1', 'machine-b'],
    ['tasks', 'task-1', undefined],
    ['tasks', 'task-2', undefined],
  ])
})
