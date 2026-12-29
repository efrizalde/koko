// Settings › Agent providers in the full app against a mocked daemon: captures the page while updates wait, run, fail and
// sit at rest, and checks what each button asks the daemon for. The settings document comes from a scratch `kokod`.
//
//   bun scripts/agent-providers-shots.ts --kokod <path> [--out <dir>] [--light] [--old-daemon]
import assert from 'node:assert/strict'
import { spawn } from 'node:child_process'
import { mkdtempSync, readFileSync, rmSync } from 'node:fs'
import path from 'node:path'
import { KokoClient } from '../../../packages/koko-client/src/client.ts'
import { ACP_AGENTS_FEATURE, HARNESS_UPDATE_CONTROL_FEATURE, PROTOCOL_VERSION, type HarnessUpdate, type ProviderKind } from '../../../packages/koko-client/src/types.ts'
import { capture, launch, outputDir, scratchDataDir, settled } from '../native/check-harness.ts'

const argv = process.argv.slice(2)
const option = (name: string) => (argv.includes(name) ? argv[argv.indexOf(name) + 1] : undefined)
const kokod = option('--kokod') ?? process.env.KOKOD ?? 'kokod'
const out = option('--out') ?? outputDir('agent-providers')
const theme = argv.includes('--light') ? 'light' : 'dark'
/** A daemon from before `harness_updates.check` and `.cancel`. */
const old = argv.includes('--old-daemon')

async function defaultSettings() {
  const dir = mkdtempSync(path.join(scratchDataDir(), 'settings-defaults-'))
  const child = spawn(kokod, ['--data-dir', dir, '--port', '0'], { stdio: 'ignore' })
  const closed = new Promise<void>((resolve) => child.once('close', () => resolve()))
  try {
    let port = ''
    for (let i = 0; i < 200 && !port; i++) { try { port = readFileSync(path.join(dir, 'daemon.port'), 'utf8').trim() } catch { await Bun.sleep(50) } }
    assert.ok(port, 'the scratch daemon wrote its port')
    const client = new KokoClient({ url: `ws://127.0.0.1:${port}/ws`, token: readFileSync(path.join(dir, 'daemon.token'), 'utf8').trim() })
    client.connect()
    for (let i = 0; client.status !== 'open' && i < 200; i++) await Bun.sleep(50)
    const settings = await client.call('settings.get', {})
    client.close()
    return settings
  } finally {
    child.kill()
    await closed
    rmSync(dir, { recursive: true, force: true })
  }
}

const ago = (seconds: number) => new Date(Date.now() - seconds * 1000).toISOString()
const now = ago(0)
const agent = (kind: string, display_name: string, version: string | null, unavailable_reason: string | null = null) => ({ kind, display_name, available: version !== null, binary_path: version === null ? null : `C:\\Users\\me\\bin\\${kind}.exe`, version, unavailable_reason, supported_permission_modes: ['supervised', 'auto', 'full-access'], supports_fork: true, supports_model_switch: true, supports_effort_switch: true, supported_efforts: [], models: [], instances: ['default'] })
const providers = [
  agent('claude-code', 'Claude Code', '2.1.358 (Claude Code)'), agent('codex', 'Codex', 'codex-cli 0.180.0'), agent('opencode', 'OpenCode', 'opencode v2.6.3'),
  agent('pi', 'pi', null, "pi isn't installed or isn't on PATH. Install with: npm install -g @earendil-works/pi-coding-agent"),
  agent('omp', 'Oh My Pi', 'omp/19.8.12'), agent('cursor', 'Cursor', 'SDK 1.4.2'), agent('antigravity', 'Antigravity', '1.6.4'),
  agent('grok-build', 'Grok Build', 'grok 2.0.25 (d45bc0d81417, public 1.0.116) [unified]'),
  agent('muse', 'Muse Code', null, "muse isn't installed or isn't on PATH. Install with: irm https://dev.meta.ai/install.ps1 | iex"),
]
const record = (kind: ProviderKind, version: string, latest: string, patch: Partial<HarnessUpdate> = {}): HarnessUpdate =>
  ({ kind, status: 'not_checked', message: '', version, checked_at: null, latest_version: latest, latest_checked_at: ago(300), update_available: version !== latest, install: 'script', ...patch })
const atWork = (): HarnessUpdate[] => [
  record('claude-code', '2.1.354', '2.1.358', { status: 'waiting', message: 'Updates when 2 running chats finish', install: 'native' }),
  record('codex', '0.180.0', '0.180.0', { install: 'standalone' }),
  record('opencode', '2.6.3', '2.6.7', { install: 'scoop' }),
  record('omp', '19.8.12', '19.8.16', { status: 'updating', message: 'Downloading', started_at: ago(34), progress_percent: 42, install: 'npm' }),
  record('antigravity', '1.6.4', '1.6.5', { status: 'updating', message: 'Downloading', started_at: ago(130) }),
  record('grok-build', '1.0.116', '1.0.122', { status: 'failed', message: 'Update failed. Run the harness updater in your terminal to resolve it. error: could not reach storage.googleapis.com' }),
]
const atRest = (): HarnessUpdate[] => atWork().map((item) => record(item.kind, item.latest_version!, item.latest_version!, { status: 'current', install: item.install }))

let settings: Record<string, any> = await defaultSettings()
let updates = atWork()
const calls: { method: string; params: any }[] = []
const server = Bun.serve({
  port: 0, hostname: '127.0.0.1',
  fetch(req, self) { if (self.upgrade(req)) return; return new Response('fixture') },
  websocket: {
    open(ws) { ws.subscribe('all') },
    async message(ws, raw) {
      const { id, method, params } = JSON.parse(String(raw))
      calls.push({ method, params })
      let result: any = {}
      let error = ''
      switch (method) {
        case 'daemon.info': result = { features: [ACP_AGENTS_FEATURE, ...(old ? [] : [HARNESS_UPDATE_CONTROL_FEATURE])], protocol_version: PROTOCOL_VERSION, environment_id: 'agent-providers', version: '1.0.0', hostname: 'Fixture', os: 'windows', arch: 'x86_64', data_dir: '/fixture' }; break
        case 'projects.list': result = { projects: [{ id: 'fixture', name: 'Fixture', path: '/fixture', is_git: true, created_at: now, updated_at: now }] }; break
        case 'threads.list': result = { threads: [], activity: [] }; break
        case 'providers.list': result = { providers }; break
        case 'acp.agents.list': result = { agents: [{ instance: 'copilot', name: 'GitHub Copilot', agent: { source: 'registry', registry_id: 'copilot', version: '1.0.129', env: {} }, capabilities: { auth_methods: [] } }] }; break
        case 'acp.registry.list': result = { agents: [] }; break
        case 'acp.registry.icons': result = { icons: {} }; break
        case 'settings.get': result = settings; break
        case 'settings.update': settings = params.settings; result = settings; ws.send(JSON.stringify({ jsonrpc: '2.0', method: 'settings.changed', params: { settings } })); break
        case 'harness_updates.list': result = { updates }; break
        case 'harness_updates.check': await Bun.sleep(400); result = { updates, unreachable: [] }; break
        case 'harness_updates.run': case 'harness_updates.cancel': result = updates.find((item) => item.kind === params.kind); break
        case 'events.subscribe': result = { subscription_id: 'fixture', head_seq: 0, replay_ready: true }; break
        case 'usage.limits': result = { providers: [], accounts: [], refreshing: [] }; break
        case 'daemon.activity': result = { live_sessions: 0, idle_sessions: 0, terminals: 0, connections: 1 }; break
        case 'providers.accounts.list': result = { accounts: [] }; break
        default: if (!['ping', 'events.unsubscribe'].includes(method)) error = `Fixture rejects ${method}`
      }
      ws.send(JSON.stringify(error ? { jsonrpc: '2.0', id, error: { code: -32000, message: error } } : { jsonrpc: '2.0', id, result }))
    },
  },
})
const push = (next: HarnessUpdate[]) => { updates = next; server.publish('all', JSON.stringify({ jsonrpc: '2.0', method: 'harness_updates.changed', params: { updates } })) }

const scratch = mkdtempSync(path.join(scratchDataDir(), 'agent-providers-'))
const f = await launch(path.join(import.meta.dir, '../src/main.tsx'), {
  KOKO_URL: `ws://127.0.0.1:${server.port}/ws`, KOKO_TOKEN: 'fixture', KOKO_DATA_DIR: scratch, KOKO_CLIENT_CONFIG_DIR: scratch, KOKO_GPUIX_CREDENTIALS_DIR: scratch,
  KOKO_APPEARANCE: theme, KOKO_OPAQUE: '1', KOKO_NO_ACTIVATE: '1',
})
const a = f.app
const shot = async (name: string) => { await Bun.sleep(500); console.log(await capture(f, path.join(out, `${name}-${theme}.png`))) }
/** Do `act` and wait until the daemon was asked for `method`. */
const asked = async (method: string, kind: string | undefined, act: () => Promise<void>) => {
  calls.length = 0
  await act()
  const found = await settled(async () => calls.find((call) => call.method === method && call.params?.kind === kind), Boolean)
  assert.ok(found, `${method} ${kind ?? ''} was not asked for; got ${calls.map((call) => call.method).join(', ')}`)
}
const text = async (id: string) => a.getByTestId(id).textContent()
try {
  await a.getByTestId('app-ready').waitFor({ timeoutMs: 60_000 })
  for (let i = 0; i < 10 && !(await a.getByTestId('page-settings').count()); i++) {
    await a.getByTestId('rail-settings').click()
    await a.getByTestId('page-settings').waitFor({ timeoutMs: 600 }).catch(() => {})
  }
  for (let i = 0; i < 20 && !(await a.getByTestId('agent-page').count()); i++) { await a.getByTestId('settings-tab-agents').click(); await Bun.sleep(250) }
  await a.getByTestId('agent-row-codex').waitFor({ timeoutMs: 10_000 })
  await shot('working')

  assert.match(await text('agent-row-claude-code'), /Updates when 2 running chats finish/)
  assert.match(await text('agent-row-codex'), /Up to date/)
  assert.match(await text('agent-row-omp'), /Downloading · 42% · \d+s/)
  assert.match(await text('agent-row-antigravity'), /Downloading · 2m \d+s/)
  assert.match(await text('agent-row-grok-build'), /1\.0\.116[\s\S]*The update to 1\.0\.122 didn’t finish/)
  assert.equal(await a.getByTestId('agent-row-cursor').count(), 0, 'Cursor is Grok Build now')
  if (old) assert.equal(await a.getByTestId('agent-stop-claude-code').count(), 0, 'an older daemon cannot stop an update')
  else await asked('harness_updates.cancel', 'claude-code', () => a.getByTestId('agent-stop-claude-code').click())
  // The check asks the feeds and installs nothing.
  await asked(old ? 'harness_updates.list' : 'harness_updates.check', undefined, () => a.getByTestId('agents-check').click())
  await Bun.sleep(900)
  assert.ok(!calls.some((call) => call.method === 'harness_updates.run'), 'a check runs no updater')
  await asked('harness_updates.run', 'opencode', () => a.getByTestId('agent-update-opencode').click())
  await asked('harness_updates.run', 'grok-build', () => a.getByTestId('agent-update-grok-build').click())
  await Bun.sleep(300)
  await a.getByTestId('agent-details-grok-build').click()
  await shot('details')
  await a.getByTestId('agent-details-grok-build').click()

  push(atRest())
  await settled(() => text('agent-row-omp'), (value) => value.includes('Up to date'))
  assert.equal(await a.getByTestId('agents-update-all').count(), 0)
  await a.mouse.wheel({ x: 900, y: 500 }, 0, -500)
  await Bun.sleep(400)
  for (const kind of ['pi', 'muse']) {
    assert.equal(await a.getByTestId(`settings-agent-enabled-${kind}`).count(), 0, `${kind} is not installed, so it has no switch`)
    assert.equal(await a.getByTestId(`agent-install-${kind}`).count(), 1)
  }
  await shot('rest')
  console.log(`PASS ${theme}`)
} catch (error) {
  await shot('failure')
  throw error
} finally {
  await f.close()
  server.stop(true)
  rmSync(scratch, { recursive: true, force: true })
}
