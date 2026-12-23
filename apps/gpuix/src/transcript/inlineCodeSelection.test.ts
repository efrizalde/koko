// Double-click inline code expansion (#1622): the word the native node
// selected grows to its whole snippet, and only then.
import { expect, test } from 'bun:test'
import { inlineCodeExpansion, inlineCodeSpans } from './inlineCodeSelection.ts'

const range = (text: string, word: string, at = 0) => {
  const start = text.indexOf(word, at)
  return { elementId: 1, sub: 0, start, end: start + word.length, text }
}

test('a multi-word snippet expands from any word inside it', () => {
  const source = 'Run `git commit --amend --no-edit` first.'
  const run = 'Run git commit --amend --no-edit first.'
  expect(inlineCodeExpansion(range(run, 'commit'), source))
    .toEqual({ start: 4, end: 32, text: 'git commit --amend --no-edit' })
  expect(inlineCodeExpansion(range(run, '--no-edit'), source)?.text)
    .toBe('git commit --amend --no-edit')
})

test('a snippet that is its own painted run expands to the whole run', () => {
  const source = 'Open `src/app/main.ts:42` now.'
  expect(inlineCodeExpansion(range('src/app/main.ts:42', 'main'), source))
    .toEqual({ start: 0, end: 18, text: 'src/app/main.ts:42' })
})

test('ordinary prose keeps its word', () => {
  const source = 'Run the tests, then `git status` to check.'
  const run = 'Run the tests, then git status to check.'
  expect(inlineCodeExpansion(range(run, 'tests'), source)).toBeNull()
  expect(inlineCodeExpansion(range(run, 'status'), source)?.text).toBe('git status')
})

test('prose repeating the snippet words does not expand', () => {
  const source = 'Type npm test, or run `npm test` here.'
  const run = 'Type npm test, or run npm test here.'
  // The snippet text occurs twice in the run, so neither copy expands.
  expect(inlineCodeExpansion(range(run, 'npm'), source)).toBeNull()
  expect(inlineCodeExpansion(range(run, 'npm', 10), source)).toBeNull()
})

test('a selection already wider than the snippet is left alone', () => {
  const source = 'Run `git status` now.'
  const run = 'Run git status now.'
  expect(inlineCodeExpansion({ elementId: 1, sub: 0, start: 0, end: run.length, text: run }, source)).toBeNull()
  expect(inlineCodeExpansion(range(run, 'git status'), source)).toBeNull()
})

test('spans skip fences, indented code, and escaped backticks', () => {
  const source = [
    'Use `one two` here.',
    '',
    '```sh',
    'echo `not a span`',
    '```',
    '',
    '    `also not` a span',
    '',
    'Escaped \\`tick\\` and ``code `tick` inside`` done.',
  ].join('\n')
  expect(inlineCodeSpans(source)).toEqual(['one two', 'code `tick` inside'])
})

test('a span padded with spaces renders and copies trimmed', () => {
  expect(inlineCodeSpans('Run ` git status ` now.')).toEqual(['git status'])
  const source = 'Run ` git status ` now.'
  expect(inlineCodeExpansion(range('Run git status now.', 'status'), source)?.text).toBe('git status')
})

test('link text code still expands, so selection never needs navigation', () => {
  const source = 'See [`src/app/main.ts`](src/app/main.ts) for it.'
  const run = 'See src/app/main.ts for it.'
  expect(inlineCodeExpansion(range(run, 'main'), source)?.text).toBe('src/app/main.ts')
})
