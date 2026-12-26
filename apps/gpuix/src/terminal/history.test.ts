import { describe, expect, test } from 'bun:test'
import { exitBadge, HISTORY_LIMIT, historyFolder, historyMeta, historySpoken, historyWhen, insertText, runText } from './history.ts'
import type { CommandHistoryEntry } from '../../../../packages/koko-client/src/types.ts'

const entry = (over: Partial<CommandHistoryEntry>): CommandHistoryEntry => ({
  id: 1,
  terminal_id: '00000000-0000-0000-0000-000000000001',
  cwd: '/work/demo',
  command: 'cargo test',
  display_command: 'cargo test',
  secret_like: false,
  started_at: new Date(1_700_000_000_000).toISOString(),
  ...over,
})

describe('command history rows', () => {
  test('the exit badge tells success, failure, unknown, and running apart', () => {
    expect(exitBadge(entry({ exit_code: 0, finished_at: 'x' }))).toEqual({ label: 'exit 0', tone: 'ok' })
    expect(exitBadge(entry({ exit_code: 101, finished_at: 'x' }))).toEqual({ label: 'exit 101', tone: 'failed' })
    expect(exitBadge(entry({ exit_code: null, finished_at: 'x' })).tone).toBe('unknown')
    expect(exitBadge(entry({ exit_code: null, finished_at: null })).label).toBe('running')
  })

  test('insert never runs and run always ends with Enter', () => {
    expect(insertText(entry({ command: 'make build' }))).toBe('make build')
    expect(insertText(entry({ command: 'echo a\necho b' }))).toBe('echo a echo b')
    expect(runText(entry({ command: 'make build' }))).toBe('make build\r')
    expect(runText(entry({ command: 'echo a\necho b' }))).toBe('echo a\recho b\r')
  })

  test('spoken results stay silent browsing, searching, and failed, then name loaded matches', () => {
    const base = { query: '', failures: false, pending: false, failed: false, count: 3, emptyText: 'No commands match.' }
    expect(historySpoken(base)).toBe('')
    expect(historySpoken({ ...base, query: '  ' })).toBe('')
    expect(historySpoken({ ...base, query: 'git', pending: true })).toBe('Searching command history.')
    expect(historySpoken({ ...base, query: 'git', failed: true })).toBe('')
    expect(historySpoken({ ...base, query: ' git ', count: 1 })).toBe('1 command matches “git”.')
    expect(historySpoken({ ...base, query: 'git', failures: true, count: 2 })).toBe('2 failed commands match “git”.')
    expect(historySpoken({ ...base, failures: true, count: 1 })).toBe('1 failed command.')
    expect(historySpoken({ ...base, query: 'git', count: HISTORY_LIMIT })).toBe(`Showing ${HISTORY_LIMIT} commands matching “git”. More may be available.`)
    expect(historySpoken({ ...base, failures: true, count: HISTORY_LIMIT })).toBe(`Showing ${HISTORY_LIMIT} failed commands. More may be available.`)
    expect(historySpoken({ ...base, query: 'git', count: 0 })).toBe('No commands match.')
  })

  test('the meta line names project, folder, and time', () => {
    const now = 1_700_000_000_000 + 5 * 60_000
    expect(historyMeta(entry({ project_name: 'demo' }), now)).toBe('demo · demo · 5m ago')
    expect(historyMeta(entry({ secret_like: true, display_command: 'TOKEN=•••• make' }), now)).toContain('masked')
    expect(historyFolder('C:\\work\\demo\\')).toBe('demo')
    expect(historyWhen(new Date(now - 30_000).toISOString(), now)).toBe('just now')
    expect(historyWhen('not a date', now)).toBe('')
  })
})
