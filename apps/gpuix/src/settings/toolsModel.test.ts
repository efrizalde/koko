import { describe, expect, test } from 'bun:test'
import type { McpGatewayFoundServer, McpGatewayServerView } from '../../../../packages/koko-client/src/types.ts'
import { emptyForm, filterTools, formFromServer, nameProblem, processSummary, scopeSummary, serverFromForm, serverMatches, serverOrder, serverStatus, transportSummary } from './toolsModel.ts'

const view = (name: string, state: McpGatewayServerView['status']['state'], extra: Partial<McpGatewayServerView['status']> = {}): McpGatewayServerView => ({
  server: { name, enabled: true, transport: { kind: 'stdio', command: 'npx', args: ['-y', name] } },
  status: { state, ...extra },
})

describe('serverOrder', () => {
  test('servers that need the person lead, then by name', () => {
    const order = serverOrder([view('b', 'connected'), view('z', 'failed'), view('a', 'connected'), view('y', 'needs_sign_in'), view('c', 'not_running', { missing_variables: ['HOST'] })])
    expect(order.map((entry) => entry.server.name)).toEqual(['c', 'y', 'z', 'a', 'b'])
  })
})

describe('serverStatus', () => {
  test('words each state with its fix', () => {
    expect(serverStatus(view('a', 'connected', { tools: ['x', 'y'], omitted_tools: ['bad'] }), true)).toEqual({ line: 'Running, 2 tools. 1 left out of agents’ lists.', tone: 'normal', fix: null })
    expect(serverStatus(view('a', 'failed', { problem: 'Koko can’t find npx.' }), true)).toEqual({ line: 'Koko can’t find npx.', tone: 'danger', fix: 'check' })
    expect(serverStatus(view('a', 'needs_sign_in'), true).fix).toBe('add_token')
    expect(serverStatus(view('a', 'not_running', { missing_secrets: ['TOKEN'] }), true).line).toBe('Needs TOKEN. Use Add token to enter the value.')
    expect(serverStatus(view('a', 'not_running', { missing_variables: ['HOST', 'REGION'] }), true)).toEqual({ line: 'Needs environment variables HOST, REGION. Set them for Koko, or press the row to add a default.', tone: 'warning', fix: null })
    const both = serverStatus(view('a', 'failed', { missing_secrets: ['TOKEN'], missing_variables: ['HOST'] }), true)
    expect(both.line).toContain('secret TOKEN')
    expect(both.line).toContain('environment variable HOST')
    expect(both.line).toContain('Use Add token to enter the secret')
    expect(both.fix).toBe('add_token')
    expect(serverStatus(view('a', 'connected', { tools: ['x'] }), false).line).toBe('Off while the gateway is off.')
  })
})

describe('summaries', () => {
  test('transport and scope read plainly', () => {
    const server = view('github', 'connected').server
    expect(transportSummary(server)).toBe('npx -y github')
    expect(scopeSummary(server, () => undefined)).toBe('Every project and agent')
    expect(scopeSummary({ ...server, scope: { projects: ['p1'], harnesses: ['claude-code', 'codex'] } }, (id) => id === 'p1' ? 'Koko' : undefined)).toBe('Only Koko · Claude Code, Codex')
  })
})

describe('forms', () => {
  test('names follow the daemon’s rule', () => {
    expect(nameProblem('github')).toBeNull()
    expect(nameProblem('GitHub')).not.toBeNull()
    expect(nameProblem('koko-x')).not.toBeNull()
    expect(nameProblem('a__b')).not.toBeNull()
    expect(nameProblem('')).not.toBeNull()
  })

  test('a saved secret round-trips as kept, a new one carries its value', () => {
    const form = formFromServer({ name: 'gh', transport: { kind: 'stdio', command: 'gh-mcp', env: { TOKEN: { secret: true }, MODE: { value: 'ro' } } } })
    expect(form.values).toEqual([{ key: 'TOKEN', value: '', secret: true, saved: true }, { key: 'MODE', value: 'ro', secret: false, saved: false }])
    const saved = serverFromForm(form)
    expect(saved).toEqual({ server: { name: 'gh', enabled: true, transport: { kind: 'stdio', command: 'gh-mcp', env: { TOKEN: { secret: true }, MODE: { value: 'ro' } } }, scope: {} } })
  })

  test('refuses what the daemon would', () => {
    expect(serverFromForm({ ...emptyForm(), name: 'x' })).toEqual({ problem: 'Enter the command that starts the server.' })
    expect(serverFromForm({ ...emptyForm(), name: 'x', kind: 'http', url: 'http://example.com' })).toHaveProperty('problem')
    expect(serverFromForm({ ...emptyForm(), name: 'x', command: 'run', values: [{ key: 'T', value: '', secret: true, saved: false }] })).toEqual({ problem: 'Enter the secret value for T.' })
    const local = serverFromForm({ ...emptyForm(), name: 'x', kind: 'http', url: 'http://127.0.0.1:9000/mcp', projects: ['p'] })
    expect(local).toEqual({ server: { name: 'x', enabled: true, transport: { kind: 'http', url: 'http://127.0.0.1:9000/mcp' }, scope: { projects: ['p'] } } })
  })
})

describe('processes', () => {
  test('the row says how the server runs; an address has no process to say', () => {
    expect(processSummary({ ...view('browser', 'connected'), per_thread: true })).toBe('One process per thread (automatic)')
    expect(processSummary(view('github', 'connected'))).toBe('One shared process (automatic)')
    const forced = view('browser', 'connected')
    expect(processSummary({ ...forced, server: { ...forced.server, process: 'shared' }, per_thread: false })).toBe('One shared process')
    expect(processSummary({ server: { name: 'web', transport: { kind: 'http', url: 'https://example.com/mcp' } }, status: { state: 'connected' } })).toBeNull()
  })
  test('automatic is left out when saved; an override round-trips', () => {
    const form = { ...emptyForm(), name: 'browser', command: 'npx', args: '@playwright/mcp' }
    const auto = serverFromForm(form)
    expect('server' in auto && auto.server.process).toBeUndefined()
    const pinned = serverFromForm({ ...form, process: 'per_thread' })
    expect('server' in pinned && pinned.server.process).toBe('per_thread')
    expect(formFromServer({ name: 'b', transport: { kind: 'stdio', command: 'npx' }, process: 'shared' }).process).toBe('shared')
    expect(formFromServer({ name: 'b', transport: { kind: 'stdio', command: 'npx' } }).process).toBe('auto')
  })
})

describe('idle stops', () => {
  test('a server stopped for being idle says so and that it starts again', () => {
    expect(serverStatus(view('a', 'not_running', { stopped_idle: true }), true)).toEqual({ line: 'Stopped because no thread used it for a while. It starts again when a thread needs it.', tone: 'normal', fix: 'check' })
    expect(serverStatus(view('a', 'not_running'), true).line).toBe('Starts when a thread that may use it begins a turn.')
  })
  test('keep running is left out unless chosen, and round-trips', () => {
    const form = { ...emptyForm(), name: 'db', command: 'npx', args: 'db-mcp' }
    const plain = serverFromForm(form)
    expect('server' in plain && plain.server.keep_running).toBeUndefined()
    const warm = serverFromForm({ ...form, keepRunning: true })
    expect('server' in warm && warm.server.keep_running).toBe(true)
    expect(formFromServer({ name: 'db', transport: { kind: 'stdio', command: 'npx' }, keep_running: true }).keepRunning).toBe(true)
    expect(formFromServer({ name: 'db', transport: { kind: 'stdio', command: 'npx' } }).keepRunning).toBe(false)
  })
})

describe('search', () => {
  const web: McpGatewayServerView = { server: { name: 'docs', transport: { kind: 'http', url: 'https://example.com/mcp' } }, status: { state: 'connected' } }
  const found: McpGatewayFoundServer[] = [
    { harness: 'claude-code', name: 'linear', server: { name: 'linear', transport: { kind: 'http', url: 'https://mcp.linear.app/mcp' } } },
    { harness: 'codex', name: 'files', server: { name: 'files', transport: { kind: 'stdio', command: 'npx', args: ['-y', 'server-files'] } } },
  ]
  const saved = [view('github', 'connected'), web, view('broken', 'failed')]

  test('matches name, address, command and source agent, case-insensitively', () => {
    expect(serverMatches(saved[0].server, 'GIT')).toBe(true)
    expect(serverMatches(web.server, 'EXAMPLE.com')).toBe(true)
    expect(serverMatches(found[1].server, 'server-files')).toBe(true)
    expect(filterTools(saved, found, 'claude').found.map((entry) => entry.name)).toEqual(['linear'])
    expect(filterTools(saved, found, 'codex').found.map((entry) => entry.name)).toEqual(['files'])
  })

  test('a section with no matches comes back empty, and clearing restores everything', () => {
    const onlyFound = filterTools(saved, found, 'linear')
    expect(onlyFound.servers).toEqual([])
    expect(onlyFound.found).toHaveLength(1)
    const none = filterTools(saved, found, 'zzz')
    expect(none.servers).toEqual([])
    expect(none.found).toEqual([])
    const cleared = filterTools(saved, found, '  ')
    expect(cleared.servers).toHaveLength(3)
    expect(cleared.found).toHaveLength(2)
    expect(cleared.hiddenAttention).toBe(0)
  })

  test('a hidden server that needs attention is counted, a shown one is not', () => {
    expect(filterTools(saved, found, 'github').hiddenAttention).toBe(1)
    expect(filterTools(saved, found, 'broken').hiddenAttention).toBe(0)
    expect(filterTools([view('needy', 'not_running', { missing_secrets: ['TOKEN'] })], [], 'zzz').hiddenAttention).toBe(1)
  })
})
