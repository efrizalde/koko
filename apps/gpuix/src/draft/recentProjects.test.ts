// Recorded project use: parsing, and following a project across machines.
import { expect, test } from 'bun:test'
import type { LogicalProject } from '../../../../packages/koko-client/src/machineMerge.ts'
import type { Project } from '../../../../packages/koko-client/src/types.ts'
import { lastUsedProjectId, parseRecentProjects, recentAtByProjectId, recentProjectKey } from './recentProjects.ts'

const project = (id: string, name = id): Project => ({
  id, name, path: `/home/me/${name}`, is_git: true, brief_in_all_threads: false,
  created_at: '2026-01-01T00:00:00Z', updated_at: '2026-01-01T00:00:00Z',
})
const logical = (key: string, copies: [string, string][]): LogicalProject => ({
  key,
  instances: copies.map(([machineId, id]) => ({ machineId, project: project(id) })),
  primary: { machineId: copies[0]![0], project: project(copies[0]![1]) },
} as LogicalProject)

test('parsing keeps only finite positive times, newest first', () => {
  expect(parseRecentProjects(null)).toEqual({})
  expect(parseRecentProjects([1, 2])).toEqual({})
  expect(parseRecentProjects({ a: 5, b: 'soon', c: -1, d: Number.NaN, e: 9 })).toEqual({ e: 9, a: 5 })
})

test('use recorded on one machine reads back on another copy', () => {
  const copies = [logical('repo:koko', [['laptop', 'p-laptop'], ['vps', 'p-vps']])]
  expect(recentProjectKey('p-vps', copies)).toBe('repo:koko')
  expect(recentProjectKey('unknown', copies)).toBe('unknown')
  const recorded = { 'repo:koko': 42 }
  expect(recentAtByProjectId([project('p-laptop')], copies, recorded).get('p-laptop')).toBe(42)
  expect(lastUsedProjectId([project('other'), project('p-laptop')], copies, recorded)).toBe('p-laptop')
  expect(lastUsedProjectId([project('other')], copies, recorded)).toBeNull()
})
