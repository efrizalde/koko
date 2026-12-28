import { describe, expect, test } from 'bun:test'
import { emptyReferences } from './promptDraft.ts'
import { createStashStore, stashPreview, STASH_LIMIT, type StashEntry } from './stash.ts'

const entry = (id: string, text = `prompt ${id}`): StashEntry => ({
  id,
  at: '2026-01-01T00:00:00Z',
  text,
  attachments: [],
  references: emptyReferences(),
  machine: '',
})

function store(initial: StashEntry[] = []) {
  let saved = initial
  const stashes = createStashStore(() => saved, (entries) => { saved = entries })
  return { stashes, saved: () => saved }
}

describe('prompt stash', () => {
  test('entries list newest first and persist', () => {
    const { stashes, saved } = store()
    stashes.add(entry('a'))
    stashes.add(entry('b'))
    expect(stashes.list().map((e) => e.id)).toEqual(['b', 'a'])
    expect(saved().map((e) => e.id)).toEqual(['a', 'b'])
    stashes.remove('b')
    expect(stashes.list().map((e) => e.id)).toEqual(['a'])
  })

  test('a full stash refuses instead of dropping the oldest', () => {
    const { stashes } = store()
    for (let i = 0; i < STASH_LIMIT; i++) expect(stashes.add(entry(`e${i}`))).toBe(true)
    expect(stashes.add(entry('overflow'))).toBe(false)
    expect(stashes.list().length).toBe(STASH_LIMIT)
    expect(stashes.get('e0')).toBeDefined()
    stashes.remove('e0')
    expect(stashes.add(entry('overflow'))).toBe(true)
  })

  test('subscribers hear about changes', () => {
    const { stashes } = store()
    let heard = 0
    const off = stashes.subscribe(() => { heard++ })
    stashes.add(entry('a'))
    stashes.remove('a')
    stashes.remove('a')
    expect(heard).toBe(2)
    off()
    stashes.add(entry('b'))
    expect(heard).toBe(2)
  })

  test('the preview names the prompt or its files', () => {
    expect(stashPreview(entry('a', '  fix   the\nlogin  '))).toBe('fix the login')
    const files = { ...entry('b', ''), attachments: [{ id: 'x', name: 'log.txt', media_type: 'text/plain', size: 1, label: 'file1', path: '/tmp/log.txt' }] }
    expect(stashPreview(files)).toBe('log.txt')
    const family = '\u{1F468}\u200D\u{1F469}\u200D\u{1F467}'
    expect(stashPreview(entry('d', `${'a'.repeat(78)}${family}tail`))).toBe(`${'a'.repeat(78)}${family}…`)
    expect(stashPreview(entry('e', `${'a'.repeat(79)}${family}tail`))).toBe(`${'a'.repeat(79)}…`)
  })

  test('a quote-only prompt previews its quote and keeps its chips', () => {
    const quote = {
      id: 'q1', text: 'the retry loop never backs off', role: 'assistant' as const,
      truncated: false, sourceThreadId: 'thread-1', sourceSeq: 4, comment: 'check this',
    }
    const held = { ...entry('c', ''), quotes: [quote] }
    expect(stashPreview(held)).toBe('the retry loop never backs off')
    const { stashes, saved } = store()
    expect(stashes.add(held)).toBe(true)
    expect(saved()[0]?.quotes).toEqual([quote])
    expect(stashes.list()[0]?.quotes?.[0]?.comment).toBe('check this')
  })
})
