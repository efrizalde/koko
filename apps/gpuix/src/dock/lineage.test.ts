import { expect, test } from 'bun:test'
import { lineageRows } from '../../../../packages/koko-client/src/delegations.ts'
import type { Thread } from '../../../../packages/koko-client/src/types.ts'
import { lineageThreads } from './lineage.ts'

const thread = (id: string, fields: Partial<Thread> = {}): Thread => ({
  id, project_id: 'project', title: id, provider: { kind: 'claude-code', instance: 'default' }, permission_mode: 'supervised',
  status: 'idle', cwd: '/', pinned: false, created_at: '2026-10-01T00:00:00Z', updated_at: '2026-10-01T00:00:00Z', last_seq: 0, ...fields,
})
const fork = (thread_id: string): Thread['forked_from'] => ({ thread_id, title: 'Original title', turn_id: 'turn', conversation: 'native', environment: 'local' })
const quote = (thread_id: string): Thread['quoted_from'] => ({ thread_id, seq: 3, role: 'assistant' })

test('follows a mixed parent chain and keeps renamed side chats and quotes out of the agent tree', () => {
  const root = thread('root')
  const quoted = thread('quoted', { quoted_from: quote(root.id) })
  const parent = thread('parent', { parent_thread_id: quoted.id })
  const owner = thread('owner', { forked_from: fork(parent.id) })
  const chat = thread('chat', { title: 'A new name', forked_from: fork(owner.id) })
  const citation = thread('citation', { quoted_from: quote(owner.id) })
  const agent = thread('agent', { parent_thread_id: owner.id, subagent: {
    task_id: 'task', root_thread_id: owner.id, parent_turn_id: 'turn', started_at: owner.created_at, status: 'completed', result: 'Review complete',
  } })
  const nested = thread('nested', { parent_thread_id: agent.id })
  const { ancestors, branches, agents } = lineageThreads([
    root, parent, quoted, owner, chat, citation, agent, nested, thread('other', { title: 'Side chat' }),
    thread('sibling', { forked_from: fork(parent.id) }), thread('grandchild', { quoted_from: quote(chat.id) }),
  ], owner.id)
  expect(ancestors).toEqual([parent, quoted, root])
  expect(branches).toEqual([chat, citation])
  expect(lineageRows(agents, owner.id, { expanded: { agent: true } }).map(row => row.thread)).toEqual([agent, nested])
})

test('only side chats link back to a main chat and stay outside lineage', () => {
  const root = thread('root')
  const chat = thread('renamed', { forked_from: { ...fork(root.id)!, side_chat: true } })
  const branch = thread('branch', { forked_from: { ...fork(root.id)!, side_chat: false } })
  const all = [root, chat, branch]
  expect(lineageThreads(all, root.id)).toMatchObject({ branches: [branch], sideChats: [chat] })
  expect(lineageThreads(all, chat.id)).toMatchObject({ ancestors: [], sideParent: root })
  expect(lineageThreads(all, branch.id).sideParent).toBeUndefined()
})

test('live siblings supplement a stale project listing without duplicating or regressing agents', () => {
  const root = thread('root')
  const first = thread('first', { parent_thread_id: root.id, last_seq: 3 })
  const second = thread('second', { parent_thread_id: root.id })
  const { agents } = lineageThreads([root, first], root.id, [{ ...first, last_seq: 1 }, second])
  expect(agents).toEqual([first, second])
})

test('cycles cannot put an ancestor back in the tree, and duplicate or hidden links do not appear', () => {
  const owner = thread('owner', { quoted_from: quote('parent') })
  const parent = thread('parent', { parent_thread_id: owner.id })
  const child = thread('child', { parent_thread_id: owner.id, forked_from: fork(owner.id) })
  const forked = thread('fork', { forked_from: fork(owner.id) })
  const { ancestors, branches, agents } = lineageThreads([
    owner, parent, child, forked, forked, thread('gone', { status: 'archived', quoted_from: quote(owner.id) }),
    thread('audit', { parent_thread_id: owner.id, inbound: { machine_id: 'peer', thread_id: 'source', title: 'Audit' } }),
  ], owner.id)
  expect(ancestors).toEqual([parent])
  expect(branches).toEqual([forked])
  expect(agents).toEqual([child])
})

test('model-comparison siblings cross-link by group id; archiving one leaves the others', () => {
  const owner = thread('owner', { comparison_group_id: 'group-1', model: 'opus' })
  const sibling = thread('sibling', { comparison_group_id: 'group-1', model: 'gpt', created_at: '2026-10-01T00:00:01Z' })
  const archived = thread('archived', { comparison_group_id: 'group-1', status: 'archived' })
  const other = thread('other', { comparison_group_id: 'group-2' })
  const { siblings, branches, agents } = lineageThreads([owner, sibling, archived, other], owner.id)
  expect(siblings).toEqual([sibling])
  expect(branches).toEqual([])
  expect(agents).toEqual([])
  // From the sibling's side the owner is its compare link.
  expect(lineageThreads([owner, sibling], sibling.id).siblings).toEqual([owner])
})
