import { describe, expect, test } from 'bun:test'
import type { Project, Space } from '../../../../packages/koko-client/src/types.ts'
import { FREE_CHAT_PROJECT_ID } from '../../../../packages/koko-client/src/types.ts'
import { projectPageFor } from './projectPages.ts'
import {
  folderName,
  parseFolders,
  projectSummaryBadges,
  rootAccessApplyParams,
  rootRemoveApplyParams,
  validateTaskPrefix,
  visibleProjects,
  worktreeDefaultChoice,
  worktreeDefaultValue,
} from './projectsModel.ts'

const now = '2026-12-30T10:00:00Z'

const makeProject = (overrides: Partial<Project> = {}): Project => ({
  id: 'p1',
  name: 'acme-web',
  path: '/dev/acme-web',
  is_git: true,
  brief_in_all_threads: false,
  created_at: now,
  updated_at: now,
  ...overrides,
})

const spaces: Space[] = [
  { id: 's-work', name: 'Work', color: 'blue', logo: { kind: 'initials' }, is_default: true, position: 0, created_at: now, updated_at: now },
  { id: 's-home', name: 'Personal', color: 'green', logo: { kind: 'initials' }, is_default: false, position: 1, created_at: now, updated_at: now },
]

describe('projectsModel', () => {
  test('visibleProjects excludes Free Chat and filters across name, path, prefix, members, and roots', () => {
    const list: Project[] = [
      makeProject({ id: FREE_CHAT_PROJECT_ID, name: 'Free chat', path: '/tmp' }),
      makeProject({ id: 'p-web', name: 'acme-web', path: '/dev/acme-web', task_prefix: 'WEB', roots: [{ id: 'r1', alias: 'design-tokens', path: '/dev/tokens', status: 'ok' }] }),
      makeProject({ id: 'p-grp', name: 'platform', path: '/dev/platform', kind: 'group', members: [{ path: 'billing-api', name: 'billing-api', status: 'ok' }] }),
    ]
    expect(visibleProjects(list, '').map((p) => p.id)).toEqual(['p-web', 'p-grp'])
    expect(visibleProjects(list, 'tokens').map((p) => p.id)).toEqual(['p-web'])
    expect(visibleProjects(list, 'web').map((p) => p.id)).toEqual(['p-web'])
    expect(visibleProjects(list, 'billing').map((p) => p.id)).toEqual(['p-grp'])
    expect(visibleProjects(list, 'nonexistent')).toEqual([])
  })

  test('validateTaskPrefix uppercases and enforces 2 to 5 ASCII letters', () => {
    expect(validateTaskPrefix('web')).toEqual({ ok: true, value: 'WEB' })
    expect(validateTaskPrefix(' koko ')).toEqual({ ok: true, value: 'KOKO' })
    expect(validateTaskPrefix('ABCDE')).toEqual({ ok: true, value: 'ABCDE' })
    expect(validateTaskPrefix('A').ok).toBe(false)
    expect(validateTaskPrefix('ABCDEF').ok).toBe(false)
    expect(validateTaskPrefix('AB1').ok).toBe(false)
  })

  test('worktreeDefaultChoice and worktreeDefaultValue round-trip inherit, on, off', () => {
    expect(worktreeDefaultChoice(undefined)).toBe('inherit')
    expect(worktreeDefaultChoice(null)).toBe('inherit')
    expect(worktreeDefaultChoice(true)).toBe('on')
    expect(worktreeDefaultChoice(false)).toBe('off')
    expect(worktreeDefaultValue('inherit')).toBeNull()
    expect(worktreeDefaultValue('on')).toBe(true)
    expect(worktreeDefaultValue('off')).toBe(false)
  })

  test('projectSummaryBadges shows repos, extra folders, space, and missing warning', () => {
    const project = makeProject({
      kind: 'group',
      space_id: 's-work',
      members: [
        { path: 'api', name: 'api', status: 'ok' },
        { path: 'web', name: 'web', status: 'missing' },
      ],
      roots: [{ id: 'r1', alias: 'docs', path: '/dev/docs', status: 'ok' }],
    })
    expect(projectSummaryBadges(project, spaces)).toEqual([
      { key: 'repos', label: '2 repos', variant: 'info' },
      { key: 'folders', label: '+1 folder', variant: 'info' },
      { key: 'space', label: 'Work', variant: 'outline' },
      { key: 'missing', label: 'Missing folder', variant: 'warning' },
    ])
    // Single space hides redundant space badge.
    expect(projectSummaryBadges(makeProject({ space_id: 's-work' }), [spaces[0]!])).toEqual([])
  })

  test('rootAccessApplyParams updates only the target root access and keeps revision', () => {
    const project = makeProject({
      roots_revision: 4,
      roots: [
        { id: 'r1', alias: 'tokens', path: '/dev/tokens', access: 'read_only', status: 'ok' },
        { id: 'r2', alias: 'specs', path: '/dev/specs', access: 'read_write', status: 'ok' },
      ],
    })
    expect(rootAccessApplyParams(project, 'r1', 'read_write')).toEqual({
      project_id: 'p1',
      expected_revision: 4,
      roots: [
        { id: 'r1', path: '/dev/tokens', alias: 'tokens', access: 'read_write' },
        { id: 'r2', path: '/dev/specs', alias: 'specs', access: 'read_write' },
      ],
    })
  })

  test('rootRemoveApplyParams drops only the target root and keeps revision', () => {
    const project = makeProject({
      roots_revision: 7,
      roots: [
        { id: 'r1', alias: 'tokens', path: '/dev/tokens', access: 'read_only', status: 'ok' },
        { id: 'r2', alias: 'specs', path: '/dev/specs', access: 'read_write', status: 'ok' },
      ],
    })
    expect(rootRemoveApplyParams(project, 'r1')).toEqual({
      project_id: 'p1',
      expected_revision: 7,
      roots: [
        { id: 'r2', path: '/dev/specs', alias: 'specs', access: 'read_write' },
      ],
    })
  })

  test('parseFolders strips invalid entries and deduplicates', () => {
    expect(parseFolders('target, node_modules, .git, .., a/b, target')).toEqual(['target', 'node_modules'])
    expect(folderName('/Users/alex/dev/acme-web/')).toBe('acme-web')
  })

  test('projectPageFor maps project sections to projects or defaults sub-page', () => {
    expect(projectPageFor('project-list')).toBe('projects')
    expect(projectPageFor('project-defaults-worktrees')).toBe('defaults')
    expect(projectPageFor('project-defaults-threads')).toBe('defaults')
    expect(projectPageFor('project-defaults-source')).toBe('defaults')
    expect(projectPageFor(null)).toBe('projects')
  })
})
