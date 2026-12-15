// A terminal tab whose thread lives on another machine: away it names that machine instead of claiming the shell
// ended, and when the machine flips back to reachable the same tab re-checks and shows the original shell.
import { afterAll, afterEach, describe, expect, mock, test } from 'bun:test'
import { harness } from '../dialogs/gpuixHarness.tsx'

const real = {
  state: { ...(await import('../state.ts')) },
  machines: { ...(await import('../machines/index.ts')) },
}

let live = false
let owner: string | undefined = 'studio'
let terminals: { id: string }[] = []
let listCalls = 0
const client = {
  call: async (method: string) => {
    if (method === 'terminals.list') { listCalls++; return { terminals } }
    if (method === 'terminals.create') return { id: 'fresh' }
    return {}
  },
}

mock.module('../state.ts', () => ({
  ...real.state,
  useApp: (select: (s: unknown) => unknown) => select({ status: 'open', threads: [], projects: [], selectedId: 'thread', open: { thread: null } }),
  machineOfThreadId: () => owner,
  useThreadLive: () => !owner || live,
  threadClientOrNull: () => !owner || live ? client : null,
  requireThreadClient: () => {
    if (owner && !live) throw new Error('Studio is offline')
    return client
  },
}))
mock.module('../machines/index.ts', () => ({
  ...real.machines,
  useMachines: () => [{ machineId: 'studio', name: 'Studio', offline: !live, isLocal: false }],
  clientFor: () => {
    if (!live) throw new Error('Studio is offline')
    return client
  },
}))
mock.module('../terminal/Terminal.tsx', () => ({
  Screen: ({ info }: { info: { id: string } }) => <div testId="terminal-screen">{info.id}</div>,
}))

const { TerminalTab } = await import('./Body.tsx')
const { ThemeProvider } = await import('../ui.tsx')

afterAll(() => {
  mock.module('../state.ts', () => real.state)
  mock.module('../machines/index.ts', () => real.machines)
})

let mounted: ReturnType<typeof harness> | null = null
afterEach(() => { mounted?.close(); mounted = null })
const settle = (ms = 40) => new Promise((resolve) => setTimeout(resolve, ms))

function open(tab: { kind: 'terminal'; id: string; machineId?: string } = { kind: 'terminal', id: 't1' }) {
  const h = harness()
  mounted = h
  const replaced: string[] = []
  const render = () => h.render(<ThemeProvider><TerminalTab threadId="thread" tab={tab} onReplace={(id) => replaced.push(id)} /></ThemeProvider>)
  render()
  return { h, render, replaced }
}

describe('a thread terminal on another machine', () => {
  test('away it names the machine, and on reconnect the same tab shows the original shell', async () => {
    live = false; owner = 'studio'; terminals = [{ id: 't1' }]; listCalls = 0
    const tab = open()
    await settle()
    expect(tab.h.text()).toContain('Studio is offline')
    expect(tab.h.text()).toContain('Its shell may still be running')
    expect(tab.h.text()).not.toContain('This terminal has ended')
    expect(tab.h.find('terminal-tab-restart')).toBeUndefined()
    expect(listCalls).toBe(0)

    live = true
    tab.render()
    await settle()
    expect(tab.h.find('terminal-screen')).toBeDefined()
    expect(tab.h.text()).toContain('t1')
    expect(listCalls).toBe(1)

    // A later drop keeps the found screen (it resubscribes itself), and the return does not re-list.
    live = false
    tab.render()
    await settle()
    expect(tab.h.find('terminal-screen')).toBeDefined()
    live = true
    tab.render()
    await settle()
    expect(tab.h.find('terminal-screen')).toBeDefined()
    expect(listCalls).toBe(1)
  })

  test('a shell gone after reconnect offers a fresh terminal in the same tab', async () => {
    live = false; owner = 'studio'; terminals = []; listCalls = 0
    const tab = open()
    await settle()
    expect(tab.h.text()).toContain('Studio is offline')

    live = true
    tab.render()
    await settle()
    expect(tab.h.text()).toContain('This terminal has ended')
    const restart = tab.h.find('terminal-tab-restart')
    expect(restart).toBeDefined()
    tab.h.fire(restart!, { eventType: 'click' })
    await settle()
    expect(tab.replaced).toEqual(['fresh'])
  })
})

describe('terminals that behave as before', () => {
  test('a local terminal that is gone offers a fresh one', async () => {
    live = true; owner = undefined; terminals = []; listCalls = 0
    const tab = open()
    await settle()
    expect(tab.h.text()).toContain('This terminal has ended')
    expect(tab.h.find('terminal-tab-restart')).toBeDefined()
    expect(listCalls).toBe(1)
  })

  test('a machine terminal keeps its ended state while its machine is offline, then comes back', async () => {
    live = false; owner = undefined; terminals = [{ id: 't1' }]; listCalls = 0
    const tab = open({ kind: 'terminal', id: 't1', machineId: 'studio' })
    await settle()
    expect(tab.h.text()).toContain('This terminal has ended')
    expect(tab.h.text()).toContain('Studio is offline. Its shell may still be running; reopen this tab when it is back.')
    expect(tab.h.find('terminal-tab-restart')).toBeDefined()
    expect(listCalls).toBe(0)

    live = true
    tab.render()
    await settle()
    expect(tab.h.find('terminal-screen')).toBeDefined()
    expect(listCalls).toBe(1)
  })
})
