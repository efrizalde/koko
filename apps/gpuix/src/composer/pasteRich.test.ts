// Rich paste fixtures: the plain and HTML flavors a copying app puts on the
// clipboard together. List markers in the plain flavor must not desync link
// restoration, and a marker typed as content must survive.
import { expect, test } from 'bun:test'
import { restorePastedLinks } from './pasteRich.ts'

test('a numbered list keeps the link in an item and the link after the list', () => {
  const plain = '1. Read the guide\n2. Ship it\n\nDetails are in the notes.'
  const html = '<ol><li>Read <a href="https://example.com/guide">the guide</a></li><li>Ship it</li></ol><p>Details are in <a href="https://example.com/notes">the notes</a>.</p>'
  expect(restorePastedLinks(plain, html)).toBe(
    '1. Read [the guide](https://example.com/guide)\n2. Ship it\n\nDetails are in [the notes](https://example.com/notes).',
  )
})

test('a bulleted list keeps the link in an item and the link after the list', () => {
  const plain = '• Read the guide\n• Ship it\n\nDetails are in the notes.'
  const html = '<ul><li>Read <a href="https://example.com/guide">the guide</a></li><li>Ship it</li></ul><p>Details are in <a href="https://example.com/notes">the notes</a>.</p>'
  expect(restorePastedLinks(plain, html)).toBe(
    '- Read [the guide](https://example.com/guide)\n- Ship it\n\nDetails are in [the notes](https://example.com/notes).',
  )
})

test('markers already in the plain flavor are not doubled, and missing markers are restored', () => {
  const html = '<ul><li>See <a href="https://example.com">this</a></li></ul>'
  expect(restorePastedLinks('- See this', html)).toBe('- See [this](https://example.com)')
  expect(restorePastedLinks('See this', html)).toBe('- See [this](https://example.com)')
})

test('a number typed as content at an item start is not eaten as the marker', () => {
  const html = '<ol><li>1. first, see <a href="https://example.com">this</a></li><li>done</li></ol>'
  // The plain flavor carries the list marker and the typed number.
  expect(restorePastedLinks('1. 1. first, see this\n2. done', html)).toBe('1. 1. first, see [this](https://example.com)\n2. done')
  // No marker in the plain flavor: the typed number is the content.
  expect(restorePastedLinks('1. first, see this\ndone', html)).toBe('1. 1. first, see [this](https://example.com)\n2. done')
})

test('a bullet typed as content at an item start is not eaten as the marker', () => {
  const html = '<ul><li>• starred, see <a href="https://example.com">this</a></li></ul>'
  expect(restorePastedLinks('• • starred, see this', html)).toBe('- • starred, see [this](https://example.com)')
})

test('a paste without lists restores its links', () => {
  expect(restorePastedLinks('Read the guide today.', '<p>Read <a href="https://example.com/guide">the guide</a> today.</p>'))
    .toBe('Read [the guide](https://example.com/guide) today.')
})

test('plain-text-only pastes and pastes without links are unchanged', () => {
  expect(restorePastedLinks('1. Read the guide', null)).toBeNull()
  expect(restorePastedLinks('1. Read the guide', undefined)).toBeNull()
  expect(restorePastedLinks('1. Read the guide', '<ol><li>Read the guide</li></ol>')).toBeNull()
  expect(restorePastedLinks('', '<p><a href="https://example.com">x</a></p>')).toBeNull()
})

test('flavors that disagree paste as plain text', () => {
  const html = '<ol><li>Read <a href="https://example.com/guide">the guide</a></li></ol><p>Other words.</p>'
  expect(restorePastedLinks('1. Read the guide\n\nDifferent words.', html)).toBeNull()
  expect(restorePastedLinks('Something else entirely', html)).toBeNull()
})

test('nested lists and a list start keep their structure', () => {
  const plain = '3. Outer\n   • Inner link\n4. Next'
  const html = '<ol start="3"><li>Outer<ul><li>Inner <a href="https://example.com">link</a></li></ul></li><li>Next</li></ol>'
  expect(restorePastedLinks(plain, html)).toBe('3. Outer\n   - Inner [link](https://example.com)\n4. Next')
})

test('unsafe link targets stay plain text', () => {
  expect(restorePastedLinks('Click here', '<p>Click <a href="javascript:alert(1)">here</a></p>')).toBeNull()
  expect(restorePastedLinks('Mail me', '<p>Mail <a href="mailto:ada@example.com">me</a></p>'))
    .toBe('Mail [me](mailto:ada@example.com)')
})

test('entities and wrapped app markup read as their text', () => {
  const plain = '1. Fish & chips\n\nSee the menu'
  const html = '<meta charset="utf-8"><b id="docs-internal-guid-x"><ol><li><span>Fish &amp; chips</span></li></ol><p>See <a href="https://example.com/menu?a=1&amp;b=2">the menu</a></p></b>'
  expect(restorePastedLinks(plain, html)).toBe('1. Fish & chips\n\nSee [the menu](https://example.com/menu?a=1&b=2)')
})
