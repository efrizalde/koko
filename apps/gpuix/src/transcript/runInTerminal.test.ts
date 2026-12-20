import { describe, expect, test } from 'bun:test'
import { insertInTerminal, reusableTerminal, runInFreshTerminal, runInTerminal, runnableCode, type RunDeps, type RunTerminalClient } from './runInTerminal.ts'
import type { MarkdownPart } from './markdown.tsx'
import type { Group, Tab } from '../tabs/model.ts'
import { clearSuggestion, suggestionFor } from '../terminal/suggestion.ts'

const part = (patch: Partial<MarkdownPart>): MarkdownPart => ({ kind: 'code', text: 'ls', language: 'bash', closed: true, key: '0', ...patch })

describe('runnableCode', () => {
  test('a closed shell block fully on screen may run', () => {
    expect(runnableCode(part({}), 1, false)).toBe(true)
    expect(runnableCode(part({ language: 'sh' }), 1, false)).toBe(true)
  })

  test('non-shell blocks never run', () => {
    expect(runnableCode(part({ language: 'python' }), 1, false)).toBe(false)
    expect(runnableCode(part({ language: 'console' }), 1, false)).toBe(false)
    expect(runnableCode(part({ language: undefined }), 1, false)).toBe(false)
    expect(runnableCode(part({ kind: 'prose' }), 1, false)).toBe(false)
  })

  test('an unclosed fence (reply cut off mid-block) never runs', () => {
    expect(runnableCode(part({ closed: false }), 1, false)).toBe(false)
  })

  test('a display-truncated block runs only once expanded', () => {
    expect(runnableCode(part({}), 3, false)).toBe(false)
    expect(runnableCode(part({}), 3, true)).toBe(true)
  })

  test('an empty block has nothing to run', () => {
    expect(runnableCode(part({ text: '  \n' }), 1, false)).toBe(false)
  })
})

const termTab = (id: string, extra: Partial<Extract<Tab, { kind: 'terminal' }>> = {}): Tab => ({ kind: 'terminal', id, ...extra })
const group = (tabs: Tab[], active: string): Group => ({ tabs, active, preview: null } as Group)

describe('reusableTerminal', () => {
  const alive = new Set(['t1', 't2', 't3'])

  test('the focused group active shell terminal wins', () => {
    const groups = [
      { leafId: 'a', group: group([termTab('t1')], 'terminal:t1') },
      { leafId: 'b', group: group([termTab('t2')], 'terminal:t2') },
    ]
    expect(reusableTerminal(groups, 'b', alive)).toBe('t2')
  })

  test('agent-CLI and other-machine terminals are never reused', () => {
    const groups = [{ leafId: 'a', group: group([termTab('t1', { cli: 'claude' }), termTab('t2', { machineId: 'm2' }), termTab('t3')], 'terminal:t1') }]
    expect(reusableTerminal(groups, 'a', alive)).toBe('t3')
  })

  test('a terminal the daemon no longer reports alive is skipped', () => {
    const groups = [{ leafId: 'a', group: group([termTab('t1'), termTab('t2')], 'terminal:t1') }]
    expect(reusableTerminal(groups, 'a', new Set(['t2']))).toBe('t2')
    expect(reusableTerminal(groups, 'a', new Set())).toBeNull()
  })
})

interface Call { method: string; params: Record<string, unknown> }

function fakeDeps(terminals: { id: string; alive: boolean }[], groups: { leafId: string; group: Group }[] = []) {
  const calls: Call[] = []
  const opened: string[] = []
  let prompted = 0
  const client: RunTerminalClient = {
    call: async (method, params) => {
      calls.push({ method, params })
      if (method === 'terminals.list') return { terminals }
      if (method === 'terminals.create') return { id: 'fresh', alive: true }
      return {}
    },
  }
  const deps: RunDeps = {
    client: () => client,
    groups: () => groups,
    focusedLeaf: () => 'a',
    openTab: (_threadId, terminal) => { opened.push(terminal.id) },
    awaitPrompt: async () => { prompted++ },
  }
  return { calls, opened, deps, prompted: () => prompted }
}

const sentText = (calls: Call[]) => Buffer.from(String(calls.find((c) => c.method === 'terminals.input')?.params.data), 'base64').toString()

describe('runInTerminal', () => {
  test('a project script never sends input to an open shell that could be busy or in another directory', async () => {
    const { calls, deps, opened } = fakeDeps([{ id: 'busy', alive: true }], [{ leafId: 'a', group: group([termTab('busy')], 'terminal:busy') }])
    const getClient = deps.client
    deps.client = (id, machine) => {
      expect(machine).toBe('remote')
      return getClient(id)
    }
    await runInFreshTerminal('thread-1', 'bun run dev', 'remote', deps)
    expect(opened).toEqual(['fresh'])
    expect(calls.find((call) => call.method === 'terminals.input')?.params.terminal_id).toBe('fresh')
    expect(sentText(calls)).toBe('bun run dev\n')
  })

  test('reuses an open shell terminal and sends the exact text plus a trailing newline', async () => {
    const { calls, opened, deps, prompted } = fakeDeps([{ id: 't1', alive: true }], [{ leafId: 'a', group: group([termTab('t1')], 'terminal:t1') }])
    const id = await runInTerminal('thread-1', 'echo "hi $HOME"\nls', deps)
    expect(id).toBe('t1')
    expect(opened).toEqual(['t1'])
    expect(prompted()).toBe(0)
    expect(calls.some((c) => c.method === 'terminals.create')).toBe(false)
    expect(sentText(calls)).toBe('echo "hi $HOME"\nls\n')
  })

  test('creates a terminal in the thread when none is open, waits for its prompt, then sends', async () => {
    const { calls, opened, deps, prompted } = fakeDeps([])
    const id = await runInTerminal('thread-1', 'pwd\n', deps)
    expect(id).toBe('fresh')
    expect(opened).toEqual(['fresh'])
    expect(prompted()).toBe(1)
    expect(calls.find((c) => c.method === 'terminals.create')?.params).toEqual({ thread_id: 'thread-1', cols: 100, rows: 24 })
    expect(sentText(calls)).toBe('pwd\n')
  })

  test('an away machine refuses before anything is created or sent', async () => {
    const { calls, deps } = fakeDeps([])
    const away: RunDeps = { ...deps, client: () => { throw Object.assign(new Error('SatyaMas is offline. Try again when it reconnects.'), { name: 'OfflineError' }) } }
    await expect(runInTerminal('thread-1', 'ls', away)).rejects.toThrow('SatyaMas is offline')
    expect(calls).toEqual([])
  })
})

describe('insertInTerminal', () => {
  test('reuses an open shell terminal and types the line with no trailing newline, so nothing runs', async () => {
    const { calls, opened, deps } = fakeDeps([{ id: 't1', alive: true }], [{ leafId: 'a', group: group([termTab('t1')], 'terminal:t1') }])
    const id = await insertInTerminal('thread-1', 'git status\n', deps)
    expect(id).toBe('t1')
    expect(opened).toEqual(['t1'])
    expect(sentText(calls)).toBe('git status')
    // The terminal marks the line as a suggestion until it is edited or run (#104).
    expect(suggestionFor('t1')).toBe('git status')
    clearSuggestion('t1')
  })

  test('creates a terminal when none is open, waits for its prompt, then inserts without running', async () => {
    const { calls, deps, prompted } = fakeDeps([])
    await insertInTerminal('thread-1', 'ls -la', deps)
    expect(prompted()).toBe(1)
    expect(sentText(calls)).toBe('ls -la')
  })

  test('escape and control characters never reach the prompt', async () => {
    const { calls, deps } = fakeDeps([{ id: 't1', alive: true }], [{ leafId: 'a', group: group([termTab('t1')], 'terminal:t1') }])
    await insertInTerminal('thread-1', '\x1b[31mecho hi\x07', deps)
    expect(sentText(calls)).toBe('echo hi')
  })

  test('a multi-line block is refused before any terminal is touched', async () => {
    const { calls, deps } = fakeDeps([])
    await expect(insertInTerminal('thread-1', 'ls\npwd', deps)).rejects.toThrow('single-line')
    expect(calls).toEqual([])
  })
})
