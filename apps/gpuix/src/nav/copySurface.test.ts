import { describe, expect, test } from 'bun:test'
import {
  decideCopy, dockReference, fileReference, issueUrl, publishSurfaceReference, pullRequestUrl,
  stripUrlCredentials, tabReference, threadReference, type TabContext,
} from './copySurface.ts'
import type { Tab } from '../tabs/model.ts'

const ctx: TabContext = {
  threadId: 'thread-1',
  cwd: '/repo/worktree',
  projectPath: '/repo',
  machineId: null,
  localMachineId: 'local',
  previewAddress: 'https://example.com/page',
  pullRequest: 'https://github.com/acme/app/pull/7',
  diff: { kind: 'commit', text: 'abc1234' },
  review: { kind: 'pull-request-url', text: 'https://github.com/acme/app/pull/9' },
}

describe('stripUrlCredentials', () => {
  test('removes userinfo and secret query parameters, keeps the rest', () => {
    expect(stripUrlCredentials('https://user:pass@example.com/a?x=1&token=sekret&y=2')).toBe('https://example.com/a?x=1&y=2')
    expect(stripUrlCredentials('http://localhost:5173/?access_token=abc')).toBe('http://localhost:5173/')
    expect(stripUrlCredentials('https://example.com/?API_KEY=abc&keep=1')).toBe('https://example.com/?keep=1')
  })
  test('leaves clean URLs and non-URLs alone', () => {
    expect(stripUrlCredentials('https://example.com/a?x=1')).toBe('https://example.com/a?x=1')
    expect(stripUrlCredentials('/repo/file.ts')).toBe('/repo/file.ts')
    expect(stripUrlCredentials('koko://thread/abc')).toBe('koko://thread/abc')
  })
  test('strips userinfo even when the URL does not parse', () => {
    expect(stripUrlCredentials('https://user:pass@exa mple.com/')).toBe('https://exa mple.com/')
  })
})

describe('forge URLs', () => {
  test('builds pull request and issue URLs from GitHub remotes in every spelling', () => {
    for (const remote of ['github.com/acme/app', 'git@github.com:acme/app.git', 'https://github.com/acme/app', 'ssh://git@github.com/acme/app.git']) {
      expect(pullRequestUrl(remote, 7)).toBe('https://github.com/acme/app/pull/7')
      expect(issueUrl(remote, 3)).toBe('https://github.com/acme/app/issues/3')
    }
  })
  test('builds GitLab merge request and issue URLs', () => {
    expect(pullRequestUrl('gitlab.example.com/team/app', 7)).toBe('https://gitlab.example.com/team/app/-/merge_requests/7')
    expect(issueUrl('git@gitlab.com:team/app.git', 3)).toBe('https://gitlab.com/team/app/-/issues/3')
  })
  test('unknown remotes have no URL', () => {
    expect(pullRequestUrl('bitbucket.org/acme/app', 7)).toBeNull()
    expect(pullRequestUrl(null, 7)).toBeNull()
    expect(issueUrl(undefined, 7)).toBeNull()
  })
})

describe('thread and file references', () => {
  test('a local thread link names no machine; a remote one does', () => {
    expect(threadReference('t1', 'local', 'local').text).toBe('koko://thread/t1')
    expect(threadReference('t1', null, 'local').text).toBe('koko://thread/t1')
    expect(threadReference('t1', 'mac-2', 'local').text).toBe('koko://thread/mac-2/t1')
  })
  test('file paths resolve against their root and carry the line', () => {
    expect(fileReference('src/a.ts', '/repo')?.text).toBe('/repo/src/a.ts')
    expect(fileReference('src/a.ts', '/repo/worktree', 42)?.text).toBe('/repo/worktree/src/a.ts:42')
    expect(fileReference('/elsewhere/a.ts', '/repo/worktree')?.text).toBe('/elsewhere/a.ts')
    expect(fileReference('src/a.ts', null)).toBeNull()
  })
})

describe('tabReference', () => {
  const ref = (tab: Tab) => tabReference(tab, ctx)
  test('chat and child-thread tabs copy thread links', () => {
    expect(ref({ kind: 'chat' })).toEqual({ kind: 'thread-link', text: 'koko://thread/thread-1' })
    expect(ref({ kind: 'thread', id: 'child-1' })).toEqual({ kind: 'thread-link', text: 'koko://thread/child-1' })
  })
  test('file, diff, preview, pull request, review and artifact tabs copy theirs', () => {
    expect(ref({ kind: 'file', path: 'src/a.ts', root: 'project' })).toEqual({ kind: 'file-path', text: '/repo/src/a.ts' })
    expect(ref({ kind: 'diff', path: 'src/a.ts' })).toEqual({ kind: 'diff-path', text: '/repo/worktree/src/a.ts' })
    expect(ref({ kind: 'diff' })).toEqual({ kind: 'commit', text: 'abc1234' })
    expect(ref({ kind: 'preview' })).toEqual({ kind: 'page-url', text: 'https://example.com/page' })
    expect(ref({ kind: 'pr', projectId: 'p', number: 7 })).toEqual({ kind: 'pull-request-url', text: 'https://github.com/acme/app/pull/7' })
    expect(ref({ kind: 'review' })).toEqual(ctx.review)
    expect(ref({ kind: 'artifact', path: 'out.html', url: 'https://user:pass@example.com/x?token=t' })).toEqual({ kind: 'page-url', text: 'https://example.com/x' })
    expect(ref({ kind: 'artifact', path: 'out.html' })).toEqual({ kind: 'file-path', text: '/repo/worktree/out.html' })
  })
  test('surfaces without a reference copy nothing', () => {
    expect(ref({ kind: 'terminal', id: 't' })).toBeNull()
    expect(ref({ kind: 'note', id: 'n' })).toBeNull()
    expect(ref({ kind: 'task', id: 't' })).toBeNull()
    expect(ref({ kind: 'image', source: 'x' })).toBeNull()
    expect(tabReference({ kind: 'preview' }, { ...ctx, previewAddress: null })).toBeNull()
    expect(tabReference({ kind: 'diff' }, { ...ctx, diff: null })).toBeNull()
  })
})

describe('dockReference', () => {
  test('a side chat links to the hosted thread on its own machine', () => {
    expect(dockReference('side:child', 'parent', 'remote')).toEqual({ kind: 'thread-link', text: 'koko://thread/remote/child' })
  })
  test('explorer and changes read their published references', () => {
    publishSurfaceReference('explorer:thread-1', { kind: 'folder-path', text: '/repo/src' })
    publishSurfaceReference('diff:thread-1:list', { kind: 'commit', text: 'abc1234' })
    expect(dockReference('explorer', 'thread-1')).toEqual({ kind: 'folder-path', text: '/repo/src' })
    expect(dockReference('changes', 'thread-1')).toEqual({ kind: 'commit', text: 'abc1234' })
    expect(dockReference('activity', 'thread-1')).toBeNull()
    expect(dockReference(null, 'thread-1')).toBeNull()
    publishSurfaceReference('explorer:thread-1', null)
    expect(dockReference('explorer', 'thread-1')).toBeNull()
  })
})

describe('decideCopy', () => {
  const base = { selection: null, terminalSelection: null, dockFocused: false, dock: null, pullsPage: false, pulls: null, tab: { kind: 'thread-link' as const, text: 'koko://thread/thread-1' } }
  test('a text selection wins over every surface', () => {
    expect(decideCopy({ ...base, selection: 'picked text', dockFocused: true, dock: { kind: 'file-path', text: '/repo/a.ts' } })).toEqual({ kind: 'selection', text: 'picked text' })
    expect(decideCopy({ ...base, terminalSelection: 'term text' })).toEqual({ kind: 'selection', text: 'term text' })
  })
  test('a whitespace-only selection does not win', () => {
    expect(decideCopy({ ...base, selection: '  \n ' })).toEqual(base.tab)
  })
  test('the focused surface decides, with no fallback behind it', () => {
    expect(decideCopy({ ...base, dockFocused: true, dock: { kind: 'file-path', text: '/repo/a.ts' } })?.text).toBe('/repo/a.ts')
    expect(decideCopy({ ...base, dockFocused: true })).toBeNull()
    expect(decideCopy({ ...base, pullsPage: true, pulls: { kind: 'issue-url', text: 'https://github.com/acme/app/issues/3' } })?.kind).toBe('issue-url')
    expect(decideCopy({ ...base, pullsPage: true })).toBeNull()
    expect(decideCopy(base)).toEqual(base.tab)
  })
})
