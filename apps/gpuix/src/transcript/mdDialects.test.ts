// Markdown dialects: alerts split out with their bodies, wiki links resolve
// only against known targets, and malformed table delimiters repair without
// touching code or a delimiter still streaming in.
import { expect, test } from 'bun:test'
import { linkifyBareUrls, repairTables, resolveWikiLinks, splitAlerts, tableCells, wikiKey, wikiTargets } from './mdDialects.ts'

test('all five alert kinds split out with labeled bodies', () => {
  for (const kind of ['NOTE', 'TIP', 'IMPORTANT', 'WARNING', 'CAUTION']) {
    const segments = splitAlerts(`Before\n\n> [!${kind}]\n> Watch out\n> here.\n\nAfter`)
    expect(segments.map((s) => s.kind)).toEqual(['text', 'alert', 'text'])
    const alert = segments[1]!
    expect(alert.kind === 'alert' ? alert.alert : '').toBe(kind.toLowerCase())
    expect(alert.kind === 'alert' && alert.body).toBe('Watch out\nhere.')
  }
})

test('alert text on the marker line and lowercase markers work', () => {
  const segments = splitAlerts('> [!warning] Careful now\n> more')
  expect(segments).toEqual([{ kind: 'alert', alert: 'warning', body: 'Careful now\nmore' }])
})

test('alerts inside code fences stay literal, plain quotes stay quotes', () => {
  const fenced = '```md\n> [!NOTE]\n> hi\n```'
  expect(splitAlerts(fenced)).toEqual([{ kind: 'text', text: fenced }])
  const quote = '> just a quote\n> [!UNKNOWN]\n> hi'
  expect(splitAlerts(quote)).toEqual([{ kind: 'text', text: quote }])
})

test('wiki links resolve only against known targets', () => {
  const resolve = (target: string) => (wikiKey(target) === 'release notes' ? 'koko://note/abc' : null)
  expect(resolveWikiLinks('See [[Release Notes]] and [[Missing]]', resolve)).toBe('See [Release Notes](<koko://note/abc>) and [[Missing]]')
  expect(resolveWikiLinks('[[Release Notes|the notes]]', resolve)).toBe('[the notes](<koko://note/abc>)')
})

test('wiki links inside code spans and fences are exempt', () => {
  const resolve = () => 'koko://note/abc'
  expect(resolveWikiLinks('`[[Note]]` and [[Note]]', resolve)).toBe('`[[Note]]` and [Note](<koko://note/abc>)')
  const fenced = '```\n[[Note]]\n```'
  expect(resolveWikiLinks(fenced, resolve)).toBe(fenced)
  expect(wikiTargets('`[[A]]` [[B]] [[B]]')).toEqual(['B'])
})

test('a valid table is untouched', () => {
  const table = '| A | B |\n| :- | -: |\n| 1 | 2 |'
  expect(repairTables(table)).toBe(table)
})

test('missing and extra delimiter cells repair to the header count', () => {
  expect(repairTables('| A | B | C |\n| --- |\n| 1 | 2 | 3 |')).toBe('| A | B | C |\n| --- | --- | --- |\n| 1 | 2 | 3 |')
  expect(repairTables('| A | B |\n| --- | --- | --- | --- |\n| 1 | 2 |')).toBe('| A | B |\n| --- | --- |\n| 1 | 2 |')
})

test('alignments carry over by position; junk dashes normalize', () => {
  expect(repairTables('| A | B | C |\n| :--- | ---: |\n| 1 | 2 | 3 |')).toBe('| A | B | C |\n| :--- | ---: | --- |\n| 1 | 2 | 3 |')
  expect(repairTables('| A | B |\n| ——— | === |\n| 1 | 2 |')).toBe('| A | B |\n| --- | --- |\n| 1 | 2 |')
  expect(repairTables('A | B\n--- | ---\n1 | 2')).toBe('A | B\n--- | ---\n1 | 2')
})

test('unrecoverable tables and streaming delimiters stay readable text', () => {
  const junk = '| A | B |\n| nope | nah |\n| 1 | 2 |'
  expect(repairTables(junk)).toBe(junk)
  const streaming = '| A | B | C |\n| --- |'
  expect(repairTables(streaming)).toBe(streaming)
  const fenced = '```\n| A | B |\n| - |\n```'
  expect(repairTables(fenced)).toBe(fenced)
})

test('escaped pipes do not split cells', () => {
  expect(tableCells('| a \\| b | c |')).toEqual(['a | b', 'c'])
  expect(repairTables('| a \\| b | c |\n| --- |\n| 1 | 2 |')).toBe('| a \\| b | c |\n| --- | --- |\n| 1 | 2 |')
})

test('bare URLs before CJK punctuation autolink without swallowing it', () => {
  expect(linkifyBareUrls('See https://example.com/path。 Next')).toBe('See [https://example.com/path](https://example.com/path)。 Next')
  expect(linkifyBareUrls('見て https://example.com/path、次')).toBe('見て [https://example.com/path](https://example.com/path)、次')
  expect(linkifyBareUrls('（https://example.com/path）')).toBe('（[https://example.com/path](https://example.com/path)）')
  expect(linkifyBareUrls('(see https://example.com/path)。')).toBe('(see [https://example.com/path](https://example.com/path))。')
})

test('bare URL linkifying leaves code, existing links, and plain URLs alone by default', () => {
  expect(linkifyBareUrls('`https://example.com/path。`')).toBe('`https://example.com/path。`')
  expect(linkifyBareUrls('[docs](https://example.com/path)。')).toBe('[docs](https://example.com/path)。')
  expect(linkifyBareUrls('<https://example.com/path>。')).toBe('<https://example.com/path>。')
  expect(linkifyBareUrls('See https://example.com/path next')).toBe('See https://example.com/path next')
  expect(linkifyBareUrls('See https://example.com/path next', { all: true })).toBe('See [https://example.com/path](https://example.com/path) next')
  expect(linkifyBareUrls('See https://example.com/a_(b) next', { all: true })).toBe('See [https://example.com/a_(b)](https://example.com/a_(b)) next')
})

test('unknown wiki links can render as plain text', () => {
  const resolve = (target: string) => (wikiKey(target) === 'known' ? 'koko://note/abc' : null)
  expect(resolveWikiLinks('[[Known]] and [[Missing|the missing one]]', resolve, { unknown: 'plain' })).toBe('[Known](<koko://note/abc>) and the missing one')
})
