import { describe, expect, test } from 'bun:test'
import { folderReferenceAllowed, partitionDropPaths, remoteFolderExplanation } from './folderDrop.ts'

describe('partitionDropPaths', () => {
  test('folders become path references, files stay uploads, order kept', () => {
    const dirs = new Set(['/work/My Notes (draft)', '/work/src'])
    expect(partitionDropPaths(['/work/a.png', '/work/My Notes (draft)', '/work/b.md', '/work/src'], (path) => dirs.has(path))).toEqual({
      folders: ['/work/My Notes (draft)', '/work/src'],
      files: ['/work/a.png', '/work/b.md'],
    })
    expect(partitionDropPaths([], () => true)).toEqual({ folders: [], files: [] })
  })
})

describe('folderReferenceAllowed', () => {
  test('only a chat on this computer may reference a local folder by path', () => {
    expect(folderReferenceAllowed(undefined)).toBe(true)
    expect(folderReferenceAllowed('instabox')).toBe(false)
  })

  test('the remote explanation names the machine and the way that works', () => {
    expect(remoteFolderExplanation('instabox', 1)).toContain('runs on instabox')
    expect(remoteFolderExplanation('instabox', 2)).toContain('Those folders are')
    expect(remoteFolderExplanation('instabox', 1)).toContain('@')
  })
})
