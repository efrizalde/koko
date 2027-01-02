import { expect, test } from 'bun:test'
import { canToggleTasks, scanTaskItems, splitTaskSegments, toggleTask } from './taskList.ts'

const found = (source: string) => scanTaskItems(source).map((item) => [item.checked, item.plainLabel, item.indent, item.ordered])

test('unordered, ordered, and nested task items in document order', () => {
  const body = [
    '- [ ] first',
    '* [x] second',
    '+ [X] third',
    '1. [ ] ordered',
    '2) [x] ordered paren',
    '- parent',
    '  - [ ] child',
    '    - [x] grandchild',
    '3. parent',
    '   - [ ] ordered child',
    '- [ ] **Bold** and `code` and [a link](https://example.com)',
    '- [ ]',
  ].join('\n')
  expect(found(body)).toEqual([
    [false, 'first', 0, null],
    [true, 'second', 0, null],
    [true, 'third', 0, null],
    [false, 'ordered', 0, '1.'],
    [true, 'ordered paren', 0, '2)'],
    [false, 'child', 2, null],
    [true, 'grandchild', 4, null],
    [false, 'ordered child', 3, null],
    [false, 'Bold and code and a link', 0, null],
    [false, '', 0, null],
  ])
})

test('lines a reader does not see as task items are not scanned', () => {
  const body = [
    '- [ ] real',
    '',
    '```md',
    '- [ ] fenced',
    '```',
    '',
    '> - [ ] quoted',
    '> [!NOTE]',
    '> - [ ] in an alert',
    '',
    '<details>',
    '- [ ] in details',
    '</details>',
    '',
    '<!--',
    '- [ ] in a comment',
    '-->',
    '',
    '<div>',
    '- [ ] in an html block',
    '',
    '    - [ ] indented code',
    '',
    '- [y] not a marker',
    '- [] not a marker',
    '- [ ]no space after the marker',
    'a paragraph - [ ] not a list item',
    '- [ ] real too',
  ].join('\n')
  expect(found(body)).toEqual([
    [false, 'real', 0, null],
    [false, 'real too', 0, null],
  ])
})

test('a details block that opens and closes on one line does not hide later items', () => {
  const body = [
    '<details><summary>Old plan</summary>done</details>',
    '',
    '- [ ] still a checkbox',
    '<details>',
    '- [ ] in details',
    '</details><details><summary>More</summary></details>',
    '',
    '- [x] after both',
  ].join('\n')
  expect(found(body)).toEqual([
    [false, 'still a checkbox', 0, null],
    [true, 'after both', 0, null],
  ])
})

test('a deeply indented item after a blank line declines instead of guessing', () => {
  // It may be a nested item or indented code inside the parent; either way the
  // native rendering stays read-only rather than risking a wrong rewrite.
  expect(found('- parent\n\n    - [ ] ambiguous\n')).toEqual([])
  expect(found('- parent\n  - [ ] child\n\n  - [ ] loose child\n')).toEqual([
    [false, 'child', 2, null],
    [false, 'loose child', 2, null],
  ])
})

test('toggle flips only the marker character, preserving the rest byte for byte', () => {
  const source = '# Plan\r\n\r\n- [ ] keep  spacing  \r\n  - [X] nested\r\n1. [ ] ordered\r\n'
  expect(toggleTask(source, 0, 0, false)).toBe('# Plan\r\n\r\n- [x] keep  spacing  \r\n  - [X] nested\r\n1. [ ] ordered\r\n')
  expect(toggleTask(source, 0, 1, true)).toBe('# Plan\r\n\r\n- [ ] keep  spacing  \r\n  - [ ] nested\r\n1. [ ] ordered\r\n')
  expect(toggleTask(source, 0, 2, false)).toBe('# Plan\r\n\r\n- [ ] keep  spacing  \r\n  - [X] nested\r\n1. [x] ordered\r\n')
})

test('toggle lands in a dirty buffer without touching the unsaved edits around it', () => {
  const dirty = 'draft intro, not saved yet\n\n- [ ] one\n- [ ] two\n\ntrailing draft\n'
  expect(toggleTask(dirty, 0, 1, false)).toBe('draft intro, not saved yet\n\n- [ ] one\n- [x] two\n\ntrailing draft\n')
})

test('duplicate labels toggle by position, not by text', () => {
  const source = '- [ ] same\n- [ ] same\n- [x] same\n'
  expect(toggleTask(source, 0, 1, false)).toBe('- [ ] same\n- [x] same\n- [x] same\n')
})

test('a stale preview cannot toggle whatever replaced the item', () => {
  // The file changed under the preview: the item at that position is already
  // checked, or gone. Both refuse rather than flipping the wrong marker.
  expect(toggleTask('- [x] changed elsewhere\n', 0, 0, false)).toBeNull()
  expect(toggleTask('no tasks left\n', 0, 0, false)).toBeNull()
  expect(toggleTask('- [ ] one\n', 0, 4, false)).toBeNull()
})

test('front matter above the body is never scanned or rewritten', () => {
  const source = '---\nchecks:\n  - [ ] yaml, not a task\n---\n- [ ] body task\n'
  const bodyOffset = source.indexOf('- [ ] body task')
  expect(toggleTask(source, bodyOffset, 0, false)).toBe('---\nchecks:\n  - [ ] yaml, not a task\n---\n- [x] body task\n')
})

test('segments split prose from task lines in order', () => {
  const segments = splitTaskSegments('Intro\n\n- [ ] one\n- plain item\n- [x] two\n\nAfter\n')
  expect(segments.map((segment) => segment.kind)).toEqual(['markdown', 'task', 'markdown', 'task', 'markdown'])
  expect(segments[0]).toEqual({ kind: 'markdown', text: 'Intro\n' })
  expect(segments[2]).toEqual({ kind: 'markdown', text: '- plain item' })
  expect(splitTaskSegments('no tasks\n')).toEqual([{ kind: 'markdown', text: 'no tasks\n' }])
})

test('checkboxes are interactive only with an editable, unconflicted buffer', () => {
  // `editable` is false for binary, truncated, read-only, and oversized files.
  expect(canToggleTasks({ editable: true, conflicted: false, hasBuffer: true })).toBe(true)
  expect(canToggleTasks({ editable: false, conflicted: false, hasBuffer: true })).toBe(false)
  expect(canToggleTasks({ editable: true, conflicted: true, hasBuffer: true })).toBe(false)
  expect(canToggleTasks({ editable: true, conflicted: false, hasBuffer: false })).toBe(false)
})
