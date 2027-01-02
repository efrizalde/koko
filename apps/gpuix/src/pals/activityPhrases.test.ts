import { describe, expect, test } from 'bun:test'
import {
  PAL_ACTIVITY_PHRASE_COUNT,
  PAL_ACTIVITY_PHRASES,
  consultationLabel,
  pickPalActivityPhrase,
  resolvePalActivityCategory,
  type PalActivityCategory,
} from './activityPhrases.ts'

describe('Pal activity phrases', () => {
  test('tagged activity translates driver summaries and keeps commands out of the status line', () => {
    const label = (name: string, summary = name) => consultationLabel({ id: 'tool', name, summary })
    expect(label('grep')).toBe('Searching files')
    expect(label('Search', 'Care roles')).toBe('Searching for Care roles')
    expect(label('Read', 'read: src/index.ts')).toBe('Reading src/index.ts')
    expect(label('Bash', 'run: bun test')).toBe('Running a command')
    expect(label('WebSearch')).toBe('Searching the web')
  })

  test('contains 110 phrases across 11 categories', () => {
    const categories = Object.keys(PAL_ACTIVITY_PHRASES) as PalActivityCategory[]
    expect(categories).toHaveLength(11)
    expect(PAL_ACTIVITY_PHRASE_COUNT).toBe(110)
    for (const cat of categories) {
      expect(PAL_ACTIVITY_PHRASES[cat]).toHaveLength(10)
    }
  })

  test('picks deterministically and cycles across ticks', () => {
    const a = pickPalActivityPhrase('working', 'riri', 0)
    const b = pickPalActivityPhrase('working', 'riri', 0)
    const c = pickPalActivityPhrase('working', 'riri', 1)
    expect(a).toBe(b)
    expect(c).not.toBe(a)
  })

  test('resolves background activity signals to the matching category', () => {
    expect(resolvePalActivityCategory({ mark: 'waiting' })).toBe('waiting')
    expect(resolvePalActivityCategory({ mark: 'working', compacting: true })).toBe('compacting')
    expect(resolvePalActivityCategory({ mark: 'working', subagentCount: 3 })).toBe('subagents')
    expect(resolvePalActivityCategory({ mark: 'working', delegating: true })).toBe('delegating')
    expect(resolvePalActivityCategory({ mark: 'working', reviewing: true })).toBe('tidying')
    expect(resolvePalActivityCategory({ mark: 'working', toolName: 'git grep foo' })).toBe('searching')
    expect(resolvePalActivityCategory({ mark: 'working', toolName: 'mcp__koko__koko_browser_read' })).toBe('browsing')
    expect(resolvePalActivityCategory({ mark: 'working', toolName: 'cargo nextest run' })).toBe('testing')
    expect(resolvePalActivityCategory({ mark: 'working' })).toBe('working')
    expect(resolvePalActivityCategory({ mark: 'none' })).toBe('idle')
  })
})
