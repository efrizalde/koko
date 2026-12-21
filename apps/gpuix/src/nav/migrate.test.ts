// "Migrate to project…": the projects offered and the message the new thread starts with.
import { expect, test } from 'bun:test'
import { FREE_CHAT_PROJECT_ID, type Project } from '../../../../packages/koko-client/src/types.ts'
import { migrationPathLabel, migrationSeed, migrationTargets } from './migrate.ts'

const project = (id: string, name: string, path: string): Project =>
  ({ id, name, path, is_git: true, brief_in_all_threads: false, created_at: '2026-12-01T00:00:00Z', updated_at: '2026-12-01T00:00:00Z' }) as Project

const projects = [
  project('wrong', 'koko-old', 'C:/dev/koko-old'),
  project('right', 'koko', 'C:/dev/koko'),
  project('web', 'Website', 'C:/dev/site'),
  project('far', 'koko', '/home/me/koko'),
  project(FREE_CHAT_PROJECT_ID, 'Chat', 'C:/Users/me'),
]
const machineOf = (id: string) => (id === 'far' ? 'laptop' : undefined)

test('offers the other projects on the thread\'s machine, never its own project or free chat', () => {
  const ids = migrationTargets(projects, { projectId: 'wrong', machine: undefined }, machineOf, '').map((p) => p.id)
  expect(ids).toEqual(['right', 'web'])
})

test('a thread on another machine is offered only that machine\'s projects', () => {
  const ids = migrationTargets(projects, { projectId: 'x', machine: 'laptop' }, machineOf, '').map((p) => p.id)
  expect(ids).toEqual(['far'])
})

test('the query matches a name or a folder, ignoring case and spaces around it', () => {
  expect(migrationTargets(projects, { projectId: 'wrong', machine: undefined }, machineOf, '  SITE ').map((p) => p.id)).toEqual(['web'])
  expect(migrationTargets(projects, { projectId: 'wrong', machine: undefined }, machineOf, 'koko').map((p) => p.id)).toEqual(['right'])
  expect(migrationTargets(projects, { projectId: 'wrong', machine: undefined }, machineOf, 'nothing')).toEqual([])
})

test('a long folder label keeps the end that tells projects apart', () => {
  const prefix = 'C:/Users/me/Documents/development/demo-projects'
  expect(migrationPathLabel(`${prefix}/api-server`)).toEndWith('api-server')
  expect(migrationPathLabel(`${prefix}/docs-site`)).toEndWith('docs-site')
  expect(migrationPathLabel('C:/dev/koko')).toBe('C:/dev/koko')
})

test('the seed names both folders and carries the transcript', () => {
  const seed = migrationSeed({ name: 'koko-old', path: 'C:/dev/koko-old' }, { name: 'koko', path: 'C:/dev/koko' }, 'User:\nfix the login')
  expect(seed).toContain('started in the wrong project: koko-old (`C:/dev/koko-old`)')
  expect(seed).toContain('continues in koko (`C:/dev/koko`)')
  expect(seed.endsWith('Transcript so far:\n\nUser:\nfix the login')).toBe(true)
})

test('a free chat source is named by its folder, and an empty transcript says so', () => {
  const seed = migrationSeed({ name: null, path: 'C:/Users/me' }, { name: 'koko', path: 'C:/dev/koko' }, '')
  expect(seed).toContain('started in the wrong project: `C:/Users/me`.')
  expect(seed.endsWith('(no messages yet)')).toBe(true)
})
