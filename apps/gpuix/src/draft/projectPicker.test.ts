// Picker order, search and same-name hints for the new chat headline.
import { expect, test } from 'bun:test'
import type { Project, Thread } from '../../../../packages/koko-client/src/types.ts'
import { filterPickerProjects, foldProjectSearch, labelMatchesSearch, orderPickerProjects, preselectedProjectId, projectPickerSpoken } from './projectPicker.ts'

const project = (id: string, name: string, path = `/home/me/${name}`): Project => ({
  id, name, path, is_git: true, brief_in_all_threads: false,
  created_at: '2026-01-01T00:00:00Z', updated_at: '2026-01-01T00:00:00Z',
})
const thread = (id: string, projectId: string, created: string, updated = created): Thread => ({
  id, project_id: projectId, title: id, provider: { kind: 'claude-code', instance: 'default' },
  permission_mode: 'supervised', status: 'idle', cwd: '/home/me', pinned: false,
  created_at: created, updated_at: updated, last_seq: 1,
} as Thread)

test('recorded use comes first, then newest thread, then name', () => {
  const projects = [project('a', 'alpha'), project('b', 'beta'), project('c', 'gamma'), project('d', 'delta')]
  const threads = [
    thread('t1', 'a', '2026-01-02T00:00:00Z'),
    thread('t2', 'b', '2026-01-03T00:00:00Z'),
    // Agent activity bumps updated_at; it must not move gamma up.
    thread('t3', 'c', '2026-01-01T00:00:00Z', '2027-01-01T00:00:00Z'),
  ]
  const rows = orderPickerProjects(projects, threads, new Map([['d', 10]]))
  expect(rows.map((row) => row.project.id)).toEqual(['d', 'b', 'a', 'c'])
  expect(preselectedProjectId(projects, threads, new Map())).toBe('b')
  expect(preselectedProjectId([], [], new Map())).toBeNull()
})

test('search folds separators and camel-case, name before path', () => {
  expect(foldProjectSearch('MyApp')).toBe('my app')
  const rows = orderPickerProjects([
    project('path', 'other', '/home/me/my-app'),
    project('camel', 'MyApp'),
    project('dash', 'my-app'),
    project('under', 'my_app'),
    project('none', 'unrelated', '/srv/elsewhere'),
  ], [], new Map([['camel', 30], ['dash', 20], ['under', 10]]))
  const found = filterPickerProjects(rows, 'my app').map((row) => row.project.id)
  expect(found).toEqual(['camel', 'dash', 'under', 'path'])
  expect(filterPickerProjects(rows, '  ').length).toBe(5)
  expect(labelMatchesSearch('Free chat', 'free')).toBe(true)
  expect(labelMatchesSearch('Add project', 'add pro')).toBe(true)
  expect(labelMatchesSearch('Free chat', 'add')).toBe(false)
})

test('search keeps non-Latin names and folds accents', () => {
  const rows = orderPickerProjects([
    project('jp', '日本語アプリ', '/home/me/日本語アプリ'),
    project('cafe', 'café-app', '/home/me/café-app'),
    project('plain', 'alpha', '/home/me/alpha'),
  ], [], new Map())
  // A query with no Latin letters used to fold to empty and keep every row.
  expect(filterPickerProjects(rows, '日本語').map((row) => row.project.id)).toEqual(['jp'])
  expect(filterPickerProjects(rows, 'cafe').map((row) => row.project.id)).toEqual(['cafe'])
  expect(filterPickerProjects(rows, 'café').map((row) => row.project.id)).toEqual(['cafe'])
  expect(labelMatchesSearch('Free chat', '日本語')).toBe(false)
  expect(projectPickerSpoken({ query: '日本語', results: 1, selected: '日本語アプリ' })).toBe('1 project. Project: 日本語アプリ.')
})

test('same-name projects show a parent folder or machine hint', () => {
  const rows = orderPickerProjects([
    project('one', 'app', '/home/me/work/app'),
    project('two', 'app', '/home/me/play/app'),
    project('three', 'app', '/home/me/work/app'),
    project('solo', 'unique', '/home/me/work/unique'),
  ], [], new Map(), (id) => (id === 'three' ? 'vps' : 'laptop'))
  const hint = (id: string) => rows.find((row) => row.project.id === id)?.hint
  expect(hint('one')).toBe('work on laptop')
  expect(hint('two')).toBe('play')
  expect(hint('three')).toBe('work on vps')
  expect(hint('solo')).toBeUndefined()
})

test('spoken line covers the count and the selected project', () => {
  expect(projectPickerSpoken({ query: '', results: 3, selected: 'koko' })).toBe('Project: koko.')
  expect(projectPickerSpoken({ query: 'ko', results: 1, selected: 'koko' })).toBe('1 project. Project: koko.')
  expect(projectPickerSpoken({ query: 'zz', results: 0, selected: 'koko' })).toBe('No project matches.')
})
