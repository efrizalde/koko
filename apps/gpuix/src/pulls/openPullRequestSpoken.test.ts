import { expect, test } from 'bun:test'
import { openPullRequestSpoken } from './openPullRequestSpoken.ts'

const base = {
  query: ' fix ',
  loaded: true,
  count: 3,
  incomplete: false,
  emptyText: 'No pull requests match this search.',
  url: null,
}

test('open pull request search speaks only settled search and link results', () => {
  expect(openPullRequestSpoken({ ...base, query: '  ' })).toBe('')
  expect(openPullRequestSpoken({ ...base, loaded: false })).toBe('')
  expect(openPullRequestSpoken(base)).toBe('3 pull requests match “fix”.')
  expect(openPullRequestSpoken({ ...base, count: 1 })).toBe('1 pull request matches “fix”.')
  expect(openPullRequestSpoken({ ...base, incomplete: true })).toBe('3 pull requests match “fix”. More may be available.')
  expect(openPullRequestSpoken({ ...base, count: 0 })).toBe(base.emptyText)
  expect(openPullRequestSpoken({ ...base, count: 0, incomplete: true })).toBe(`${base.emptyText} More may be available.`)
  expect(openPullRequestSpoken({ ...base, url: { number: 42, remote: 'acme/api', known: true, unknownText: 'Unknown.' } })).toBe('Pull request #42 in acme/api can be opened.')
  expect(openPullRequestSpoken({ ...base, url: { number: 42, remote: 'acme/api', known: false, unknownText: 'Unknown.' } })).toBe('Unknown.')
})
