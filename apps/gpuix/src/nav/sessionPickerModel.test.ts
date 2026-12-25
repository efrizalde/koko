import { expect, test } from 'bun:test'
import { FREE_CHAT_PROJECT_ID, type ProviderKind, type SavedSession, type SessionsListResult } from '../../../../packages/koko-client/src/types.ts'
import { collidingSessionLabels, LatestSessionRequests, SessionPager, SessionProjectIndex, selectedSessionIndex, type SessionRow } from './sessionPickerModel.ts'

function session(provider: ProviderKind, id: string, time: number | string, cwd = '/unknown'): SavedSession {
  return { provider, id, title: id, cwd, updated_at: typeof time === 'number' ? new Date(time).toISOString() : time }
}

const current = () => true
const index = new SessionProjectIndex([])
const unfiltered = (session: SavedSession) => index.row(session, null)

test('fills global pages from skewed providers without losing buffered rows or repeating overlapping ids', async () => {
  const codex = Array.from({ length: 137 }, (_, i) => session('codex', String(i), 300 - i))
  const pi = Array.from({ length: 85 }, (_, i) => session('pi', String(i), 150 - i))
  const omp = [session('omp', 'other', 125), session('omp', 'oldest', 1)]
  const pager = new SessionPager(['codex', 'pi', 'omp'], unfiltered)
  const calls: [ProviderKind, string | null][] = []
  const fetch = async (kind: ProviderKind, cursor: string | null) => {
    calls.push([kind, cursor])
    const all = kind === 'codex' ? codex : kind === 'pi' ? pi : omp
    const start = Number(cursor)
    const end = start + 50
    return { sessions: all.slice(start > 0 ? start - 1 : start, end), next_cursor: end < all.length ? String(end) : null }
  }

  await pager.load(fetch, current)
  const first = pager.page(0)!
  expect(first.map((row) => row.session)).toEqual(codex.slice(0, 100))
  expect(calls).toEqual([['codex', null], ['pi', null], ['omp', null], ['codex', '50']])
  await pager.load(fetch, current)
  await pager.load(fetch, current)
  const expected = [...codex, ...omp, ...pi].sort((a, b) => Date.parse(b.updated_at) - Date.parse(a.updated_at))
  const second = pager.page(1)!
  const third = pager.page(2)!
  expect(second.map((row) => row.session)).toEqual(expected.slice(100, 200))
  expect(third.map((row) => row.session)).toEqual(expected.slice(200))
  expect(pager.page(0)).toBe(first)
  expect(pager.hasMore).toBe(false)
})

test('orders timestamps chronologically and breaks ties independently of provider response order', async () => {
  const pager = new SessionPager(['pi', 'codex'], unfiltered)
  const pi = Promise.withResolvers<SessionsListResult>()
  const codex = Promise.withResolvers<SessionsListResult>()
  const load = pager.load((kind) => kind === 'codex' ? codex.promise : pi.promise, current)
  pi.resolve({ sessions: [session('pi', 'tied', '2026-01-01T01:00:00.001+01:00'), session('pi', 'newest', '2026-01-01T00:00:00.001001Z')], next_cursor: null })
  codex.resolve({ sessions: [session('codex', 'oldest', '2026-01-01T00:00:00Z'), session('codex', 'b', '2026-01-01T00:00:00.001Z'), session('codex', 'a', '2026-01-01T00:00:00.001Z')], next_cursor: null })
  await load
  expect(pager.page(0)?.map((row) => row.key)).toEqual(['pi:newest', 'codex:a', 'codex:b', 'pi:tied', 'codex:oldest'])
})

test('uses the deepest component ancestor and keeps unknown and free chat visible', () => {
  const projects = new SessionProjectIndex([
    { id: 'parent', path: 'C:\\Dev\\Koko\\', name: 'Parent', space_id: 'work' },
    { id: 'child', path: 'c:/dev/koko/tools', name: 'Tools', space_id: 'personal' },
    { id: 'unc', path: '\\\\Shared\\Dev\\Folder', name: 'Share', space_id: 'personal' },
    { id: 'posix', path: '/Dev/Koko', name: 'POSIX', space_id: 'personal' },
    { id: FREE_CHAT_PROJECT_ID, path: 'C:/Dev/Koko/chats', name: 'Chats', space_id: 'personal' },
  ])
  const row = (cwd: string, space = 'work') => projects.row(session('codex', 'test', 1, cwd), space)
  expect(row('c:/DEV/koko/.worktrees/feature')?.folder).toBe('Parent')
  expect(row('C:\\dev/koko/TOOLS/plugin')).toBeUndefined()
  expect(row('C:/dev/koko/tools/plugin', 'personal')?.folder).toBe('Tools')
  expect(row('C:/dev/koko/toolshed/app')?.folder).toBe('Parent')
  expect(row('C:/dev/koko-next')?.folder).toBe('koko-next')
  expect(row('//shared/dev/folder/src')).toBeUndefined()
  expect(row('/Dev/Koko/src')).toBeUndefined()
  expect(row('/dev/koko/src')?.folder).toBe('src')
  expect(row('C:/DEV/KOKO/CHATS/subdir')?.folder).toBe('Chats')
  expect(row('')?.session.cwd).toBe('')
})

test('bounds filtered cursor scans and preserves the prefix when the partial page grows', async () => {
  const projects = new SessionProjectIndex([{ id: 'private', path: '/private', name: 'Private', space_id: 'personal' }])
  const pager = new SessionPager(['codex', 'pi'], (session) => projects.row(session, 'work'))
  const calls: (string | null)[] = []
  const fetch = async (kind: ProviderKind, cursor: string | null) => {
    if (kind === 'pi') return { sessions: [session('pi', 'after-filtered', 5)], next_cursor: null }
    calls.push(cursor)
    const at = Number(cursor)
    if (at === 0) return { sessions: [session('codex', 'first', 100), session('codex', 'selected', 95)], next_cursor: '1' }
    if (at === 4) return { sessions: [session('codex', 'after-gap', 25)], next_cursor: null }
    return { sessions: [session('codex', `excluded-${at}`, 90 - at, '/private/worktree')], next_cursor: String(at + 1) }
  }

  await pager.load(fetch, current)
  expect(pager.page(0)?.map((row) => row.key)).toEqual(['codex:first', 'codex:selected'])
  expect(calls).toEqual([null, '1', '2', '3'])
  expect(pager.hasMore).toBe(true)
  const selected = pager.page(0)![1]!
  await pager.load(fetch, current)
  const rows = pager.page(0)!
  expect(rows.map((row) => row.key)).toEqual(['codex:first', 'codex:selected', 'codex:after-gap', 'pi:after-filtered'])
  expect(rows[selectedSessionIndex(rows, selected.key)]).toBe(selected)
  const reordered = [rows[1]!, rows[0]!]
  expect(reordered[selectedSessionIndex(reordered, selected.key)]).toBe(selected)
  expect(selectedSessionIndex(rows, 'missing')).toBe(0)
  expect(selectedSessionIndex([], selected.key)).toBe(-1)
  expect(pager.hasMore).toBe(false)
})

test('waits for delayed heads and still returns other providers when one fails', async () => {
  const pager = new SessionPager(['codex', 'pi'], unfiltered)
  const delayed = Promise.withResolvers<SessionsListResult>()
  const failed = new Error('provider unavailable')
  const survivor = session('pi', 'survives', 10)
  const load = pager.load((kind) => kind === 'codex' ? delayed.promise : Promise.resolve({ sessions: [survivor], next_cursor: null }), current)
  expect(pager.page(0)).toBeUndefined()
  delayed.reject(failed)
  await load
  expect(pager.page(0)?.map((row) => row.session)).toEqual([survivor])
  expect([...pager.errors]).toEqual([['codex', failed]])
  expect(pager.hasMore).toBe(false)
})

test('drops superseded requests and stale failures while independent providers proceed', async () => {
  const requests = new LatestSessionRequests()
  const old = Promise.withResolvers<SessionsListResult>()
  const calls: string[] = []
  let desired = ''
  const send = (kind: ProviderKind, query: string, fetch: () => Promise<SessionsListResult>) =>
    requests.request(kind, () => desired === query, async () => {
      calls.push(`${kind}:${query}`)
      return fetch()
    })
  const response = { sessions: [session('codex', 'result', 1)], next_cursor: null }
  desired = 'a'
  const a = send('codex', 'a', () => old.promise)
  desired = 'ab'
  const ab = send('codex', 'ab', async () => response)
  desired = 'abc'
  const abc = send('codex', 'abc', async () => response)
  const pi = send('pi', 'abc', async () => response)
  expect(await ab).toBeNull()
  expect(await pi).toBe(response)
  expect(calls).toEqual(['codex:a', 'pi:abc'])
  old.reject(new Error('stale failure'))
  expect(await a).toBeNull()
  expect(await abc).toBe(response)
  expect(calls).toEqual(['codex:a', 'pi:abc', 'codex:abc'])
})

test('a successful stale page cannot publish rows or fetch another cursor', async () => {
  const requests = new LatestSessionRequests()
  const delayed = Promise.withResolvers<SessionsListResult>()
  let active = true
  const isCurrent = () => active
  const pager = new SessionPager(['antigravity'], unfiltered)
  const seen: (string | null)[] = []
  const pending = pager.load((kind, cursor) => requests.request(kind, isCurrent, () => {
    seen.push(cursor)
    return delayed.promise
  }), isCurrent)
  active = false
  delayed.resolve({ sessions: [session('antigravity', 'stale', 1)], next_cursor: 'next' })
  await pending
  expect(pager.page(0)).toBeUndefined()
  expect(seen).toEqual([null])
})

test('stops a repeated cursor without dropping the other providers', async () => {
  const pager = new SessionPager(['acp', 'pi'], unfiltered)
  await pager.load(async (kind) => kind === 'acp'
    ? { sessions: [session('acp', 'same', 3)], next_cursor: 'repeated' }
    : { sessions: [session('pi', 'other', 2)], next_cursor: null }, current)
  expect(pager.page(0)?.map((row) => row.key)).toEqual(['acp:same', 'pi:other'])
  expect(pager.errors.get('acp')).toBeInstanceOf(Error)
  expect(pager.hasMore).toBe(false)
})

test('names the agent only for titles colliding in the shown rows', () => {
  const row = (provider: ProviderKind, id: string, title: string, folder = 'koko', thread_id?: string): SessionRow => ({
    key: `${provider}:${id}`,
    session: { provider, id, title, cwd: `/work/${folder}`, updated_at: new Date(1).toISOString(), thread_id },
    folder,
  })
  const claude = row('claude-code', 'a', 'Fix the picker', 'koko', 'thread-1')
  const codex = row('codex', 'b', 'fix the picker')
  const unique = row('pi', 'c', 'Write release notes')
  const labels = collidingSessionLabels([claude, codex, unique])
  expect(labels.get(claude.key)).toEqual({ agent: 'Claude Code', label: 'Fix the picker, Claude Code, koko, In Koko' })
  expect(labels.get(codex.key)).toEqual({ agent: 'Codex', label: 'fix the picker, Codex, koko' })
  expect(labels.has(unique.key)).toBe(false)
  // A search or filter leaving one shown row drops the label, clearing restores it.
  expect(collidingSessionLabels([claude]).size).toBe(0)
  expect(collidingSessionLabels([claude, codex]).size).toBe(2)
})

test('does not repeat an agent name that is already the title', () => {
  const row = (provider: ProviderKind, id: string): SessionRow => ({
    key: `${provider}:${id}`,
    session: { provider, id, title: 'Codex', cwd: '/work/koko', updated_at: new Date(1).toISOString() },
    folder: 'koko',
  })
  const labels = collidingSessionLabels([row('codex', 'a'), row('claude-code', 'b')])
  expect(labels.get('codex:a')).toEqual({ agent: undefined, label: 'Codex, koko' })
  expect(labels.get('claude-code:b')).toEqual({ agent: 'Claude Code', label: 'Codex, Claude Code, koko' })
})
