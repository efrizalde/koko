import { expect, test } from 'bun:test'
import { folderFile } from './folders.ts'

test('a folder file opens by its absolute path, in the host’s separator', () => {
  expect(folderFile({ effective_path: '/work/api/' }, 'src/routes.rs')).toBe('/work/api/src/routes.rs')
  expect(folderFile({ effective_path: 'C:\\refs\\specs' }, 'docs/checkout.md')).toBe('C:\\refs\\specs\\docs\\checkout.md')
})
