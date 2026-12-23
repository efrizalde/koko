import { expect, test } from 'bun:test'
import { applyDraft, applyEntryEdit, frontMatterStartsOpen, frontMatterSummary, quoteScalar, reconcileDrafts, serializeFrontMatter, splitFrontMatter, validateKey } from './frontMatter.ts'

const doc = (source: string) => {
  const parsed = splitFrontMatter(source)
  if (!parsed) throw new Error('expected front matter to parse')
  return parsed
}
const edited = (source: string, edit: Parameters<typeof applyEntryEdit>[1]) => {
  const result = applyEntryEdit(doc(source), edit)
  if (!result.ok) throw new Error(result.error)
  return result.source
}

const RICH = `---
# The title block
title: "Hello: World"
count: 42

draft: true
tags:
  - alpha
  # a note on beta
  - 'beta'
empty:
quoted: 'it''s'
---
# Body

Text with --- inside.
`

test('unedited front matter round-trips byte for byte', () => {
  expect(serializeFrontMatter(doc(RICH))).toBe(RICH)
})

test('CRLF front matter round-trips and new lines keep CRLF', () => {
  const source = '---\r\ntitle: Hi\r\ncount: 1\r\n---\r\nBody\r\n'
  expect(serializeFrontMatter(doc(source))).toBe(source)
  expect(edited(source, { type: 'set-scalar', entryIndex: 1, value: '2' })).toBe('---\r\ntitle: Hi\r\ncount: 2\r\n---\r\nBody\r\n')
  expect(edited(source, { type: 'add-key', key: 'new', value: 'x' })).toBe('---\r\ntitle: Hi\r\ncount: 1\r\nnew: x\r\n---\r\nBody\r\n')
})

test('entries keep their kinds, values and quoting', () => {
  const parsed = doc(RICH)
  expect(parsed.entries.map((e) => [e.key, e.kind])).toEqual([
    ['title', 'scalar'], ['count', 'scalar'], ['draft', 'scalar'], ['tags', 'list'], ['empty', 'scalar'], ['quoted', 'scalar'],
  ])
  expect(parsed.entries[0]!.scalar).toMatchObject({ value: 'Hello: World', style: 'double', type: 'string' })
  expect(parsed.entries[1]!.scalar).toMatchObject({ value: '42', type: 'number' })
  expect(parsed.entries[3]!.items!.map((i) => i.scalar.value)).toEqual(['alpha', 'beta'])
  expect(parsed.entries[4]!.scalar).toMatchObject({ value: '', type: 'null' })
  expect(parsed.entries[5]!.scalar!.value).toBe("it's")
  expect(parsed.body).toBe('# Body\n\nText with --- inside.\n')
})

test('editing one scalar rewrites only its line', () => {
  const out = edited(RICH, { type: 'set-scalar', entryIndex: 1, value: '43' })
  expect(out).toBe(RICH.replace('count: 42', 'count: 43'))
})

test('quoting: YAML would misread the new text', () => {
  const plain = { style: 'plain' as const, type: 'string' as const }
  expect(quoteScalar('', plain)).toBe('""')
  expect(quoteScalar('a: b', plain)).toBe('"a: b"')
  expect(quoteScalar('ends:', plain)).toBe('"ends:"')
  expect(quoteScalar('has #tag', plain)).toBe('"has #tag"')
  expect(quoteScalar('- item', plain)).toBe('"- item"')
  expect(quoteScalar('#tag', plain)).toBe('"#tag"')
  expect(quoteScalar(' spaced ', plain)).toBe('" spaced "')
  expect(quoteScalar('[x]', plain)).toBe('"[x]"')
  expect(quoteScalar('plain words', plain)).toBe('plain words')
})

test('quoting: the original scalar type is preserved', () => {
  // A quoted string stays a string even when the new text reads as a number or boolean.
  expect(quoteScalar('42', { style: 'double', type: 'string' })).toBe('"42"')
  expect(quoteScalar('true', { style: 'single', type: 'string' })).toBe("'true'")
  expect(quoteScalar('2026-01-01', { style: 'double', type: 'string' })).toBe('"2026-01-01"')
  // A plain string edited into boolean-looking text is quoted; numbers and booleans stay plain.
  expect(quoteScalar('true', { style: 'plain', type: 'string' })).toBe('"true"')
  expect(quoteScalar('7', { style: 'plain', type: 'number' })).toBe('7')
  expect(quoteScalar('false', { style: 'plain', type: 'boolean' })).toBe('false')
  expect(quoteScalar('words', { style: 'plain', type: 'number' })).toBe('words')
  expect(quoteScalar('say "hi"', { style: 'double', type: 'string' })).toBe('"say \\"hi\\""')
})

test('an edited quoted value keeps its quotes in the source', () => {
  const out = edited(RICH, { type: 'set-scalar', entryIndex: 0, value: '42' })
  expect(out).toContain('title: "42"')
  expect(out.replace('title: "42"', 'title: "Hello: World"')).toBe(RICH)
})

test('trailing comments survive an edit', () => {
  const source = '---\ntitle: Hi # the heading\n---\nBody\n'
  expect(edited(source, { type: 'set-scalar', entryIndex: 0, value: 'Yo' })).toBe('---\ntitle: Yo # the heading\n---\nBody\n')
})

test('add and remove keys', () => {
  const source = '---\ntitle: Hi\n---\nBody\n'
  expect(edited(source, { type: 'add-key', key: 'author', value: 'Ada' })).toBe('---\ntitle: Hi\nauthor: Ada\n---\nBody\n')
  expect(edited(source, { type: 'remove-key', entryIndex: 0 })).toBe('---\n---\nBody\n')
  // Removing a key removes the comments that belonged to it, and nothing else.
  expect(edited(RICH, { type: 'remove-key', entryIndex: 0 })).toBe(RICH.replace('# The title block\ntitle: "Hello: World"\n', ''))
})

test('empty and duplicate keys are errors, not writes', () => {
  const parsed = doc(RICH)
  expect(validateKey(parsed, '  ')).toContain('empty')
  expect(validateKey(parsed, 'title')).toContain('already')
  expect(validateKey(parsed, 'title', 0)).toBeNull()
  expect(applyEntryEdit(parsed, { type: 'add-key', key: '', value: 'x' })).toMatchObject({ ok: false })
  expect(applyEntryEdit(parsed, { type: 'add-key', key: 'count', value: 'x' })).toMatchObject({ ok: false })
  expect(applyEntryEdit(parsed, { type: 'rename-key', entryIndex: 1, key: 'title' })).toMatchObject({ ok: false })
})

test('renaming a key keeps its value bytes', () => {
  expect(edited(RICH, { type: 'rename-key', entryIndex: 0, key: 'heading' })).toBe(RICH.replace('title: "Hello: World"', 'heading: "Hello: World"'))
})

test('block list items edit, remove and add', () => {
  expect(edited(RICH, { type: 'set-list-item', entryIndex: 3, itemIndex: 0, value: 'gamma' })).toBe(RICH.replace('- alpha', '- gamma'))
  // Removing an item removes its own lead comment with it.
  expect(edited(RICH, { type: 'remove-list-item', entryIndex: 3, itemIndex: 1 })).toBe(RICH.replace("  # a note on beta\n  - 'beta'\n", ''))
  expect(edited(RICH, { type: 'add-list-item', entryIndex: 3, value: 'delta' })).toBe(RICH.replace("  - 'beta'\n", "  - 'beta'\n  - delta\n"))
  const emptied = edited('---\ntags:\n  - only\n---\nB\n', { type: 'remove-list-item', entryIndex: 0, itemIndex: 0 })
  expect(emptied).toBe('---\ntags: []\n---\nB\n')
})

test('flow lists edit in place and keep untouched tokens', () => {
  const source = '---\ntags: [alpha, "42", \'beta\']\n---\nB\n'
  const parsed = doc(source)
  expect(parsed.entries[0]).toMatchObject({ kind: 'list', flow: true })
  expect(parsed.entries[0]!.items!.map((i) => i.scalar.value)).toEqual(['alpha', '42', 'beta'])
  expect(edited(source, { type: 'set-list-item', entryIndex: 0, itemIndex: 0, value: 'a: b' })).toBe('---\ntags: ["a: b", "42", \'beta\']\n---\nB\n')
  expect(edited(source, { type: 'remove-list-item', entryIndex: 0, itemIndex: 2 })).toBe('---\ntags: [alpha, "42"]\n---\nB\n')
  expect(edited(source, { type: 'add-list-item', entryIndex: 0, value: 'new' })).toBe('---\ntags: [alpha, "42", \'beta\', new]\n---\nB\n')
})

test('nested and block values are read-only and untouched by other edits', () => {
  const source = `---
title: Hi
author:
  name: Ada
  links:
    - x
summary: |
  line one
  line two
ref: &anchor value
---
Body
`
  const parsed = doc(source)
  expect(parsed.entries.map((e) => [e.key, e.kind])).toEqual([
    ['title', 'scalar'], ['author', 'readonly'], ['summary', 'readonly'], ['ref', 'readonly'],
  ])
  expect(parsed.entries[1]!.display).toContain('name: Ada')
  expect(edited(source, { type: 'set-scalar', entryIndex: 0, value: 'Yo' })).toBe(source.replace('title: Hi', 'title: Yo'))
  expect(applyEntryEdit(parsed, { type: 'set-scalar', entryIndex: 1, value: 'x' })).toMatchObject({ ok: false })
  expect(serializeFrontMatter(parsed)).toBe(source)
})

test('malformed front matter falls back to no properties', () => {
  expect(splitFrontMatter('# Just a heading\n')).toBeNull()
  expect(splitFrontMatter('---\ntitle: Hi\n')).toBeNull() // never closed
  expect(splitFrontMatter('---\n- a list, not properties\n---\nB\n')).toBeNull()
  expect(splitFrontMatter('---\nnot a property line\n---\nB\n')).toBeNull()
  expect(splitFrontMatter('---\n\ttabbed: x\n---\nB\n')).toBeNull()
  expect(splitFrontMatter('---\ntitle: "unclosed\n---\nB\n')).not.toBeNull() // unclosed quote: read-only entry, not a crash
  expect(splitFrontMatter('---\ntitle: "unclosed\n---\nB\n')!.entries[0]!.kind).toBe('readonly')
})

test('the body is preserved exactly, delimiters included', () => {
  const source = '---\ntitle: Hi\n---\n---\nnot front matter\n...\n'
  const parsed = doc(source)
  expect(parsed.body).toBe('---\nnot front matter\n...\n')
  expect(edited(source, { type: 'set-scalar', entryIndex: 0, value: 'Yo' })).toBe('---\ntitle: Yo\n---\n---\nnot front matter\n...\n')
  const dotted = '---\ntitle: Hi\n...\nBody\n'
  expect(doc(dotted).closeRaw).toBe('...\n')
  expect(serializeFrontMatter(doc(dotted))).toBe(dotted)
})

test('empty front matter parses and accepts a first key', () => {
  const parsed = doc('---\n---\nBody\n')
  expect(parsed.entries).toEqual([])
  expect(edited('---\n---\nBody\n', { type: 'add-key', key: 'title', value: 'Hi' })).toBe('---\ntitle: Hi\n---\nBody\n')
})

test('drafts survive an external change to another entry and commit against fresh spans', () => {
  const before = doc(RICH)
  const draft = { entryRaw: before.entries[1]!.raw, field: 'value' as const, text: '100' }
  // An external edit changes the title and inserts a key above count; count itself is untouched.
  const changed = RICH.replace('title: "Hello: World"', 'title: "Changed"\nextra: yes')
  const fresh = doc(changed)
  const { kept, dropped } = reconcileDrafts(fresh, [draft])
  expect(dropped).toEqual([])
  expect(kept[0]!.entryIndex).toBe(2)
  const result = applyDraft(fresh, draft)
  expect(result).toEqual({ ok: true, source: changed.replace('count: 42', 'count: 100') })
})

test('a draft whose entry changed externally is dropped, never clobbered', () => {
  const before = doc(RICH)
  const draft = { entryRaw: before.entries[1]!.raw, field: 'value' as const, text: '100' }
  const fresh = doc(RICH.replace('count: 42', 'count: 7'))
  expect(reconcileDrafts(fresh, [draft]).kept).toEqual([])
  expect(applyDraft(fresh, draft)).toMatchObject({ ok: false })
})

test('a null scalar edited to text writes the text; cleared text writes an empty string', () => {
  expect(edited(RICH, { type: 'set-scalar', entryIndex: 4, value: 'filled' })).toBe(RICH.replace('empty:\n', 'empty: filled\n'))
  expect(edited(RICH, { type: 'set-scalar', entryIndex: 2, value: '' })).toBe(RICH.replace('draft: true', 'draft: ""'))
})

test('a cleared null stays null in its own spelling', () => {
  expect(edited('---\nkey: ~\n---\nB\n', { type: 'set-scalar', entryIndex: 0, value: '' })).toBe('---\nkey: ~\n---\nB\n')
  expect(edited('---\nkey: null\n---\nB\n', { type: 'set-scalar', entryIndex: 0, value: '' })).toBe('---\nkey: null\n---\nB\n')
  expect(edited('---\ntags: [~, b]\n---\nB\n', { type: 'set-list-item', entryIndex: 0, itemIndex: 0, value: '' })).toBe('---\ntags: [~, b]\n---\nB\n')
  expect(edited('---\ntags:\n  -\n---\nB\n', { type: 'set-list-item', entryIndex: 0, itemIndex: 0, value: '' })).toBe('---\ntags:\n  -\n---\nB\n')
})

test('YAML 1.1 boolean words stay strings when a string is edited into them', () => {
  const plain = { style: 'plain' as const, type: 'string' as const }
  expect(quoteScalar('no', plain)).toBe('"no"')
  expect(quoteScalar('on', plain)).toBe('"on"')
  expect(quoteScalar('y', plain)).toBe('"y"')
  expect(edited('---\nkey: yes\n---\nB\n', { type: 'set-scalar', entryIndex: 0, value: 'no' })).toBe('---\nkey: "no"\n---\nB\n')
  expect(edited('---\ntitle: Hi\n---\nB\n', { type: 'add-key', key: 'no', value: 'x' })).toBe('---\ntitle: Hi\n"no": x\n---\nB\n')
})

test('the folded summary names status, type and created in that order, scalars only', () => {
  const parsed = doc('---\ncreated: 2026-12-01\ntitle: Hi\ntype: note\nstatus: draft\ntags: [a, b]\n---\nB\n')
  expect(frontMatterSummary(parsed)).toBe('status: draft \u00b7 type: note \u00b7 created: 2026-12-01')
  expect(frontMatterSummary(doc('---\ntitle: Hi\nstatus:\nType: note\n---\nB\n'))).toBe('Type: note')
  expect(frontMatterSummary(doc('---\ntitle: Hi\n---\nB\n'))).toBe('')
})

test('the panel starts open for two properties or fewer and folded above that', () => {
  expect(frontMatterStartsOpen(0)).toBe(true)
  expect(frontMatterStartsOpen(2)).toBe(true)
  expect(frontMatterStartsOpen(3)).toBe(false)
})
