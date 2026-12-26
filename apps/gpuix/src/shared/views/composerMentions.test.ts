import { describe, expect, test } from 'bun:test'
import { fuzzyScore, hashAtCaret, mentionAtCaret, parseMentionQuery, rankMentionModels, rankMentionProjects, rankPullRequests, type MentionModel } from './composerMentions.ts'
import type { PullRequest } from '../../../../../packages/koko-client/src/types.ts'

const pr = (number: number, title: string, extra: Partial<PullRequest> = {}): PullRequest => ({
  number,
  title,
  url: `https://github.com/acme/app/pull/${number}`,
  state: 'OPEN',
  head: 'fix',
  base: 'main',
  is_draft: false,
  author: 'ana',
  updated_at: '2026-12-11T00:00:00Z',
  ...extra,
})

test('mention scores prefer a later word start and treat query punctuation literally', () => {
  for (const separator of [' ', '\t', '\u3000', ':', '_', '-']) {
    expect(fuzzyScore('xa+b' + separator + 'A+B', ' a+b ')).toBe(2.04)
  }
  expect(fuzzyScore('za+b', 'a+b')).toBe(4.01)
  expect(fuzzyScore('aaab', 'a+b')).toBeNull()
  expect(fuzzyScore('x---', '--')).toBe(2.01)
})

describe('mentionAtCaret', () => {
  test('opens after full-width punctuation and opening brackets, emails stay closed', () => {
    for (const text of ['你好，@file', '你好。@file', '（@file', '(@file'])
      expect(mentionAtCaret(text, text.length)).toEqual({ start: text.indexOf('@'), query: 'file' })
    // Completing right before closing punctuation keeps the query clean.
    expect(mentionAtCaret('你好，@file。', 8)).toEqual({ start: 3, query: 'file' })
    for (const text of ['mail@company.com', '你好，mail@company', '@file，', '，@file。'])
      expect(mentionAtCaret(text, text.length)).toBeNull()
  })
})

describe('mentionAtCaret with spaces', () => {
  test('an open picker stays open across spaces, an old @ never reopens', () => {
    const text = 'see @Release notes draft'
    const at = text.indexOf('@')
    expect(mentionAtCaret(text, text.length, at)).toEqual({ start: at, query: 'Release notes draft' })
    expect(mentionAtCaret('see @Release ', 13, at)).toEqual({ start: at, query: 'Release ' })
    // No continuation, or a different one: prose stays prose.
    expect(mentionAtCaret(text, text.length)).toBeNull()
    expect(mentionAtCaret(text, text.length, 0)).toBeNull()
    // A new line, a double space, or a leading space ends it.
    for (const closed of ['@Release\nnotes', '@Release  notes', '@ Release', '@Release\tnotes'])
      expect(mentionAtCaret(closed, closed.length, 0)).toBeNull()
    // An email never opens, continuation or not.
    expect(mentionAtCaret('mail@company.com', 16, 4)).toBeNull()
    expect(mentionAtCaret('mail me at a@b.co please', 24, 11)).toBeNull()
  })
})

describe('hashAtCaret', () => {
  test('opens at a token start and stays closed mid-word', () => {
    expect(hashAtCaret('#4', 2)).toEqual({ start: 0, query: '4' })
    expect(hashAtCaret('see #42', 7)).toEqual({ start: 4, query: '42' })
    expect(hashAtCaret('see #fix', 8)).toEqual({ start: 4, query: 'fix' })
    expect(hashAtCaret('color#fff', 9)).toBeNull()
    expect(hashAtCaret('see #42 done', 12)).toBeNull()
    expect(hashAtCaret('no hash', 7)).toBeNull()
  })

  test('opens after full-width punctuation, colours and URL fragments stay closed', () => {
    for (const text of ['你好，#42', '你好。#42', '（#42'])
      expect(hashAtCaret(text, text.length)).toEqual({ start: text.indexOf('#'), query: '42' })
    expect(hashAtCaret('你好，#42。', 6)).toEqual({ start: 3, query: '42' })
    for (const text of ['color:#fff', 'color#fff', 'example.com/page#section', '#42，', '，#42。'])
      expect(hashAtCaret(text, text.length)).toBeNull()
  })
})

describe('rankPullRequests', () => {
  const pulls = [
    pr(41, 'Tidy the sidebar', { updated_at: '2026-12-11T03:00:00Z' }),
    pr(42, 'Fix login redirect', { updated_at: '2026-12-11T01:00:00Z' }),
    pr(420, 'Login analytics', { updated_at: '2026-12-11T02:00:00Z' }),
    pr(7, 'Fix login again', { state: 'MERGED', updated_at: '2026-12-11T04:00:00Z' }),
  ]
  test('digits match by number, exact before prefix', () => {
    expect(rankPullRequests(pulls, '42', new Set()).map((p) => p.number)).toEqual([42, 420])
    expect(rankPullRequests(pulls, '4', new Set()).map((p) => p.number)).toEqual([41, 420, 42])
  })
  test('words search titles, open before closed, linked first', () => {
    expect(rankPullRequests(pulls, 'login', new Set()).map((p) => p.number)).toEqual([420, 42, 7])
    expect(rankPullRequests(pulls, 'login', new Set(['acme/app#7'])).map((p) => p.number)).toEqual([7, 420, 42])
    expect(rankPullRequests(pulls, '', new Set()).map((p) => p.number)).toEqual([41, 420, 42, 7])
  })
})

describe('rankMentionProjects', () => {
  const projects = [
    { name: 'Web', path: '/work/web' },
    { name: 'Worker', path: '/work/worker' },
    { name: 'Docs', path: '/work/docs' },
  ]
  test('name matches lead, folder matches follow', () => {
    expect(rankMentionProjects(projects, 'wo').map((p) => p.name)).toEqual(['Worker', 'Docs', 'Web'])
    expect(rankMentionProjects(projects, '').map((p) => p.name)).toEqual(['Docs', 'Web', 'Worker'])
    expect(rankMentionProjects(projects, 'zzz')).toEqual([])
  })
})

describe('rankMentionModels', () => {
  const model = (kind: string, id: string, displayName: string, extra: Partial<MentionModel> = {}): MentionModel => ({
    kind,
    instance: 'default',
    model: id,
    displayName,
    providerLabel: kind,
    ...extra,
  })
  const models = [
    model('codex', 'gpt-5', 'GPT-5'),
    model('claude-code', 'sonnet', 'Sonnet', { isDefault: true }),
    model('opencode', 'openai/gpt-5', 'GPT-5'),
    model('claude-code', 'opus', 'Opus'),
  ]
  test('the thread provider leads and shared names are ambiguous', () => {
    const ranked = rankMentionModels(models, '', 'claude-code')
    expect(ranked.map((r) => r.model.model)).toEqual(['sonnet', 'opus', 'gpt-5', 'openai/gpt-5'])
    expect(ranked.map((r) => r.ambiguous)).toEqual([false, false, true, true])
    expect(rankMentionModels(models, 'gpt', 'claude-code').map((r) => r.model.model)).toEqual(['gpt-5', 'openai/gpt-5'])
  })
})

describe('parseMentionQuery', () => {
  test('folder: and folders: scope to the directory picker', () => {
    expect(parseMentionQuery('folder:src')).toEqual({ kind: 'folder', prefixLength: 7, term: 'src' })
    expect(parseMentionQuery('folders:')).toEqual({ kind: 'folder', prefixLength: 8, term: '' })
    expect(parseMentionQuery('src')).toEqual({ kind: null, prefixLength: 0, term: 'src' })
    expect(parseMentionQuery('note:Release notes ')).toEqual({ kind: 'note', prefixLength: 5, term: 'Release notes' })
  })
})
