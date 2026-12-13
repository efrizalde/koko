import { expect, test } from 'bun:test'
import type { Issue, Project, PullRequest } from '../../../../packages/koko-client/src/types.ts'
import { appendLinkedIssues, matchingLinkedItems, restoreLinkedView } from './linkedItemsModel.ts'

const group = { id: 'g', kind: 'group', members: [
  { name: 'Server', path: 'api', status: 'ok' }, { name: 'Client', path: 'ui', status: 'ok' },
  { name: 'Old', path: 'old', status: 'missing' },
] } as Project
const issue: Issue = { number: 7, repo: 'api', title: 'Login hangs', url: '', state: 'OPEN', author: 'ada', created_at: '', updated_at: '', labels: [{ name: 'bug', color: '000000' }] }
const pull: PullRequest = { number: 71, repo: 'ui', title: 'Repair session', url: '', state: 'OPEN', author: 'lee', updated_at: '', head: 'fix/auth', base: 'main', is_draft: false }

test('group issue pages keep the same number in different repositories without repeating an overlapping result', () => {
  const other = { ...issue, repo: 'ui' }
  const items = appendLinkedIssues([issue], [other, issue])
  expect(items).toEqual([issue, other])
  expect(matchingLinkedItems(group, items, 'client')).toEqual([other])
})

test('search distinguishes exact issue references from longer numbers and includes branches and issue labels', () => {
  const items = [issue, pull]
  expect(matchingLinkedItems(group, items, ' #7 ')).toEqual([issue])
  expect(matchingLinkedItems(group, items, '!71')).toEqual([pull])
  expect(matchingLinkedItems(group, items, 'Auth')).toEqual([pull])
  expect(matchingLinkedItems(group, items, 'BUG')).toEqual([issue])
})

test('restoring a detail never redirects a removed group member to another repository with the same issue number', () => {
  const saved = { kind: 'issues', state: 'closed', detail: { repo: 'ui', number: 7 } } as const
  expect(restoreLinkedView(group, saved)).toEqual(saved)
  for (const repo of ['old', 'removed', undefined]) {
    expect(restoreLinkedView(group, { ...saved, detail: { repo, number: 7 } })).toEqual({ ...saved, detail: null })
  }
  expect(restoreLinkedView(group, { ...saved, detail: { repo: 'ui', number: -1 } }).detail).toBeNull()
})
