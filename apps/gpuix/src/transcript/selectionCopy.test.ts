import { describe, expect, test } from 'bun:test'
import { cleanSelectionCopy, cleanedBoundaryCopy, codeSelectionLanguage, quotedSelectionCopy } from './selectionCopy.ts'

describe('selection copy at a block boundary', () => {
  test('a paragraph before a heading, callout, or details block copies alone', () => {
    expect(cleanSelectionCopy('Warm the cache first.\n\n## ')).toBe('Warm the cache first.')
    expect(cleanSelectionCopy('Warm the cache first.\n\n> [!NOTE]')).toBe('Warm the cache first.')
    expect(cleanSelectionCopy('Warm the cache first.\n\n<details>\n')).toBe('Warm the cache first.')
    expect(cleanSelectionCopy('Warm the cache first.\n\n<details><summary></summary>')).toBe('Warm the cache first.')
  })

  test('a selection spanning blocks keeps every covered block', () => {
    const spanning = 'First paragraph.\n\nSecond paragraph.'
    expect(cleanSelectionCopy(spanning)).toBe(spanning)
    const withHeading = 'First paragraph.\n\n## Details\n\nSecond paragraph.'
    expect(cleanSelectionCopy(withHeading)).toBe(withHeading)
  })

  test('ordinary trailing text and whole messages are unchanged', () => {
    expect(cleanSelectionCopy('Ends with a hash #')).toBe('Ends with a hash #')
    expect(cleanSelectionCopy('## Title\n\nBody.')).toBe('## Title\n\nBody.')
    expect(cleanSelectionCopy('One line')).toBe('One line')
  })
  test('only a boundary-carrying selection asks the caller to copy instead of the native copy', () => {
    expect(cleanedBoundaryCopy('Warm the cache first.\n\n## ')).toBe('Warm the cache first.')
    expect(cleanedBoundaryCopy('Warm the cache first.\n\n> [!NOTE]')).toBe('Warm the cache first.')
    expect(cleanedBoundaryCopy('Warm the cache first.\n\n<details>\n')).toBe('Warm the cache first.')
    expect(cleanedBoundaryCopy('First paragraph.\n\nSecond paragraph.')).toBeNull()
    expect(cleanedBoundaryCopy('## Title\n\nBody.')).toBeNull()
    expect(cleanedBoundaryCopy(null)).toBeNull()
  })
})

describe('copying from a quote or callout', () => {
  const callout = 'Before.\n\n> [!WARNING]\n> - Warm the cache\n> - Ship it\n\nAfter.'

  test('a list inside a callout copies with markers and the callout label', () => {
    expect(quotedSelectionCopy('- Warm the cache\n- Ship it', callout))
      .toBe('> [!WARNING]\n> - Warm the cache\n> - Ship it')
    expect(quotedSelectionCopy('Warm the cache\nShip it', callout))
      .toBe('> [!WARNING]\n> - Warm the cache\n> - Ship it')
  })

  test('a nested list inside a plain quote keeps markers on both levels', () => {
    const source = '> - Outer\n>   - Inner\n> - Last'
    expect(quotedSelectionCopy('- Outer\n- Inner\n- Last', source)).toBe(source)
    expect(quotedSelectionCopy('> - Outer\n- Inner', source)).toBe('> - Outer\n>   - Inner')
  })

  test('plain paragraphs, spanning selections, and marked copies are unchanged', () => {
    expect(quotedSelectionCopy('Before.', callout)).toBeNull()
    expect(quotedSelectionCopy('Ship it\n\nAfter.', callout)).toBeNull()
    expect(quotedSelectionCopy('> - Warm the cache', callout)).toBe('> [!WARNING]\n> - Warm the cache')
    expect(quotedSelectionCopy('> - Outer', '> - Outer')).toBeNull()
  })

  test('a selection matching two different quotes is left alone', () => {
    const source = '> - Same\n\n> [!NOTE]\n> - Same'
    expect(quotedSelectionCopy('- Same', source)).toBeNull()
  })

  test('a partial line copies only its own words, marked', () => {
    expect(quotedSelectionCopy('Warm the', callout)).toBe('> [!WARNING]\n> Warm the')
  })
})

describe('code selection language (#312)', () => {
  const source = 'Try this:\n\n```rust\nlet warm = true;\nship(warm);\n```\n\nThen rest.'

  test('a selection inside a fenced block names its language', () => {
    expect(codeSelectionLanguage('let warm = true;\nship(warm);', source)).toBe('rust')
    expect(codeSelectionLanguage('warm = true', source)).toBe('rust')
    expect(codeSelectionLanguage('ship(warm);', source)).toBe('rust')
  })

  test('prose, spanning, and short selections are not code', () => {
    expect(codeSelectionLanguage('Then rest.', source)).toBeNull()
    expect(codeSelectionLanguage('ship(warm);\nThen rest.', source)).toBeNull()
    expect(codeSelectionLanguage('let', source)).toBeNull()
  })

  test('an unnamed fence is code with no language; two languages stay plain', () => {
    expect(codeSelectionLanguage('make build', '```\nmake build\n```')).toBe('')
    const both = '```rust\nrun();\n```\n\n```go\nrun();\n```'
    expect(codeSelectionLanguage('run();', both)).toBeNull()
  })

  test('an inline snippet is code with no language named', () => {
    const inline = 'Run `make build` first, then rest.'
    expect(codeSelectionLanguage('make build', inline)).toBe('')
    expect(codeSelectionLanguage('make bui', inline)).toBe('')
    expect(codeSelectionLanguage('Run make build', inline)).toBeNull()
  })

  test('the same words in prose or a second snippet stay plain', () => {
    expect(codeSelectionLanguage('make build', 'make build, or `make build` to be sure.')).toBeNull()
    expect(codeSelectionLanguage('make build', 'Run `make build`, then `make build` again.')).toBeNull()
    expect(codeSelectionLanguage('make build', '```\nmake build\n```\n\nOr `make build` inline.')).toBe('')
  })

  test('an indented block is code with no language named', () => {
    const indented = 'Try this:\n\n    make build\n    make ship\n\nThen rest.'
    expect(codeSelectionLanguage('make build\nmake ship', indented)).toBe('')
    expect(codeSelectionLanguage('make ship', indented)).toBe('')
    expect(codeSelectionLanguage('make build\nThen rest.', indented)).toBeNull()
    const tabbed = 'Try this:\n\n\tmake build\n\nThen rest.'
    expect(codeSelectionLanguage('make build', tabbed)).toBe('')
    const gapped = 'Try this:\n\n    make build\n\n    make ship\n\nThen rest.'
    expect(codeSelectionLanguage('make build\n\nmake ship', gapped)).toBe('')
  })

  test('indent that is paragraph or list content stays plain', () => {
    // No blank line before it: a paragraph continuation, not code.
    expect(codeSelectionLanguage('make build', 'Try this:\n    make build')).toBeNull()
    // Under a list item the indent is the item's own content.
    expect(codeSelectionLanguage('make build', '- First step\n\n    make build')).toBeNull()
    // The same lines in a named fence and an indented block stay plain.
    const both = '```rust\nrun();\n```\n\n    run();'
    expect(codeSelectionLanguage('run();', both)).toBeNull()
  })
})
