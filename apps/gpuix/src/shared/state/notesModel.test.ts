// Saved excerpt Markdown (#312): whole messages save whole, excerpts are
// bounded, and code excerpts keep their fence inside the quote.
import { describe, expect, test } from 'bun:test'
import { savedMessageMarkdown } from './notesModel.ts'

const id = 't1' as never

describe('savedMessageMarkdown', () => {
  test('a whole message saves whole, however long', () => {
    const text = 'word '.repeat(2000).trim()
    const body = savedMessageMarkdown(text, 'Thread', id, 7)
    expect(body).toContain(text)
    expect(body).toEndWith('[From Thread](koko://thread/t1?seq=7)')
    expect(body).not.toContain('Excerpt shortened.')
  })

  test('a prose excerpt quotes as before', () => {
    expect(savedMessageMarkdown('warm the cache', 'Thread', id, 7, {}))
      .toBe('> warm the cache\n\n[From Thread](koko://thread/t1?seq=7)')
  })

  test('a code excerpt keeps its fence and language inside the quote', () => {
    expect(savedMessageMarkdown('let warm = true;\nship(warm);', 'Thread', id, 7, { codeLanguage: 'rust' }))
      .toBe('> ```rust\n> let warm = true;\n> ship(warm);\n> ```\n\n[From Thread](koko://thread/t1?seq=7)')
  })

  test('backticks in the code lengthen the fence', () => {
    const body = savedMessageMarkdown('echo ```done```', 'Thread', id, 7, { codeLanguage: '' })
    expect(body).toStartWith('> ````\n> echo ```done```\n> ````')
  })

  test('a comment sits between the quote and the link', () => {
    expect(savedMessageMarkdown('warm the cache', 'Thread', id, 7, {}, '  this fixed the cold start  '))
      .toBe('> warm the cache\n\nthis fixed the cold start\n\n[From Thread](koko://thread/t1?seq=7)')
    expect(savedMessageMarkdown('warm the cache', 'Thread', id, 7, undefined, 'whole message, same idea'))
      .toBe('> warm the cache\n\nwhole message, same idea\n\n[From Thread](koko://thread/t1?seq=7)')
    expect(savedMessageMarkdown('warm the cache', 'Thread', id, 7, {}, '   '))
      .toBe('> warm the cache\n\n[From Thread](koko://thread/t1?seq=7)')
  })

  test('a long excerpt is bounded and says so', () => {
    const body = savedMessageMarkdown('x'.repeat(5000), 'Thread', id, 7, {})
    expect(body).toContain('x'.repeat(4000))
    expect(body).not.toContain('x'.repeat(4001))
    expect(body).toContain('\n\nExcerpt shortened.\n\n[From Thread]')
  })
})
