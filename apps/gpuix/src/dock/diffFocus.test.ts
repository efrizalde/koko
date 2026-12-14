import { describe, expect, test } from 'bun:test'
import { changedFileFor, focusedOpenFiles, normalizeDiffPath } from './diffFocus.ts'

const files = [
  { path: 'src/a.ts', old_path: null },
  { path: 'src/b.ts', old_path: 'src/old-b.ts' },
  { path: 'docs/readme.md' },
]

describe('open diff from a file link', () => {
  test('a changed file matches however its path was spelled', () => {
    expect(changedFileFor(files, 'src/a.ts')?.path).toBe('src/a.ts')
    expect(changedFileFor(files, './src//a.ts')?.path).toBe('src/a.ts')
    expect(changedFileFor(files, 'src\\a.ts')?.path).toBe('src/a.ts')
    expect(normalizeDiffPath('./src//a.ts')).toBe('src/a.ts')
  })

  test('a renamed file matches by the old name a reply linked', () => {
    expect(changedFileFor(files, 'src/old-b.ts')?.path).toBe('src/b.ts')
  })

  test('an unchanged file has no diff to open', () => {
    expect(changedFileFor(files, 'src/unchanged.ts')).toBeNull()
    expect(changedFileFor(files, '')).toBeNull()
    expect(changedFileFor([], 'src/a.ts')).toBeNull()
  })

  test('focusing expands the named file and folds every other', () => {
    expect([...focusedOpenFiles(files, 'src/b.ts')]).toEqual([
      ['src/a.ts', false],
      ['src/b.ts', true],
      ['docs/readme.md', false],
    ])
  })
})
