import { describe, expect, test } from 'bun:test'
import { exitBadge, historyFolder, historyMeta, historyWhen, insertText, runText } from './history.ts'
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

  test('the meta line names project, folder, and time', () => {
    const now = 1_700_000_000_000 + 5 * 60_000
    expect(historyMeta(entry({ project_name: 'demo' }), now)).toBe('demo · demo · 5m ago')
    expect(historyMeta(entry({ secret_like: true, display_command: 'TOKEN=•••• make' }), now)).toContain('masked')
    expect(historyFolder('C:\\work\\demo\\')).toBe('demo')
    expect(historyWhen(new Date(now - 30_000).toISOString(), now)).toBe('just now')
    expect(historyWhen('not a date', now)).toBe('')
  })
})
