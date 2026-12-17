import { expect, test } from 'bun:test'
import type { ThreadRoot } from '../../../../packages/koko-client/src/types.ts'
import { gitFolders } from './gitFolders.ts'

const root = (alias: string, is_git: boolean): ThreadRoot => ({
  root_id: alias, alias, source_path: `/src/${alias}`, effective_path: `/src/${alias}`, access: 'read_write', is_git,
})

test('only Git folders are offered, and only to a daemon that scopes Git to a folder', () => {
  const thread = { roots: [root('api', true), root('notes', false), root('web', true)] }
  expect(gitFolders(thread, true).map(f => f.alias)).toEqual(['api', 'web'])
  expect(gitFolders(thread, false)).toEqual([])
  expect(gitFolders({}, true)).toEqual([])
  expect(gitFolders(null, true)).toEqual([])
})
