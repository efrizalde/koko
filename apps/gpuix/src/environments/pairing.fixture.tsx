// "Pair a device" on a made-up machine: the real app (`main.tsx`) against one loopback fixture daemon that reports
// Tailscale on in MagicDNS HTTPS mode, two paired phones and a revoked one, and answers `access.pairing.create`.
// Run by `pairing.shots.ts`; every file stays in its scratch directory and no real tailnet name is shown.
import { mkdirSync, writeFileSync } from 'node:fs'
import path from 'node:path'
import { PROTOCOL_VERSION, type Exposure, type TokenInfo } from '../../../../packages/koko-client/src/types.ts'

for (const key of ['KOKO_DATA_DIR', 'KOKO_CLIENT_CONFIG_DIR']) {
  if (!process.env[key]) throw Error(`Pairing fixture requires ${key}`)
}

const now = Date.now()
const at = new Date(now).toISOString()
const ago = (minutes: number) => new Date(now - minutes * 60_000).toISOString()
const DNS = 'studio.tail-example.ts.net'

let exposure: Exposure = {
  tailscale: true, listeners: ['127.0.0.1:4219'], tailscale_installed: true, tailscale_running: true, tailscale_ip: '100.64.0.7',
  tailscale_dns_name: DNS, magic_dns_enabled: true, https_certs_enabled: true, tailscale_mode: 'magic_dns_https',
  tailscale_serve_url: `wss://${DNS}:8444/ws`, tailscale_serve_port: 8444,
}
const tokens: TokenInfo[] = [
  { id: 'bootstrap', label: 'bootstrap', scopes: [], created_at: ago(9000), revoked: false, role: 'admin' },
  { id: 'pixel', label: 'Pixel 9', scopes: [], created_at: ago(4000), last_used_at: ago(3), revoked: false, role: 'agent' },
  { id: 'ipad', label: 'iPad Air', scopes: [], created_at: ago(2000), last_used_at: ago(60 * 26), revoked: false, role: 'viewer', expires_at: new Date(now + 6 * 86_400_000).toISOString() },
  { id: 'old', label: 'Koko mobile', scopes: [], created_at: ago(20000), last_used_at: ago(15000), revoked: true, role: 'operator' },
]

// One project and thread, so the app opens on its home screen rather than onboarding.
const project = { id: 'fixture-project', name: 'acme-web', path: '/fixture/acme-web', is_git: true, brief_in_all_threads: false, created_at: ago(600), updated_at: ago(1) }
const thread = { id: 'fixture-thread', project_id: project.id, title: 'Fix the checkout totals', provider: { kind: 'claude-code', instance: 'default' }, permission_mode: 'supervised', status: 'idle', cwd: project.path, pinned: false, created_at: ago(30), updated_at: ago(1), last_seq: 0 }

let settings: Record<string, unknown> = {
  default_provider: 'claude-code', default_permission_mode: 'supervised', worktrees_default: false, generate_titles: true, notifications: false,
  auto_update_harnesses: false, check_harness_versions: false, auto_update_daemon: false, providers: {},
  background: { session_idle_minutes: 10, max_idle_sessions: 4, terminal_idle_minutes: 60, daemon_idle_exit_minutes: 0, save_power_on_battery: false, keep_awake_while_working: false, prewarm_first_turn: true },
  access: { tailscale: true }, computer_use: { enabled: false, foreground: 'ask', show_cursor: false },
  orchestration: { max_active_children: 4, lead_max_children: 6, max_depth: 2, lead_autonomy: 'propose_large', lead_workspace: 'shared', lead_push_without_asking: false, rotation_budget_tokens: 200000 },
}

const server = Bun.serve({ port: 0, hostname: '127.0.0.1', fetch(req, s) {
  if (new URL(req.url).pathname === '/ws' && s.upgrade(req)) return
  return new Response('Pairing fixture', { status: 404 })
}, websocket: {
  message(ws, raw) {
    const request = JSON.parse(String(raw)) as { id: number; method: string; params: Record<string, any> }
    const handlers: Record<string, () => unknown> = {
      'daemon.info': () => ({ protocol_version: PROTOCOL_VERSION, environment_id: 'studio', machine_id: 'studio', hostname: 'Studio', version: '0.1.9', os: 'windows', arch: 'x86_64', data_dir: '/fixture', scopes: ['access_read', 'access_write'], started_at: at, features: [] }),
      'projects.list': () => ({ projects: [project] }),
      'threads.list': () => ({ threads: request.params.parent_thread_id ? [] : [thread] }),
      'threads.get': () => ({ thread, transcript: [], pending_approvals: [], next_before_seq: null }),
      'threads.messages.list': () => ({ messages: [] }),
      'events.subscribe': () => ({ subscription_id: 'fixture', head_seq: 0, replay_ready: true }),
      'tasks.list': () => ({ tasks: [] }),
      'tasks.items.list': () => ({ tasks: [] }),
      'notes.list': () => ({ notes: [] }),
      'terminals.list': () => ({ terminals: [] }),
      'spaces.list': () => ({ spaces: [] }),
      'outbox.list': () => ({ items: [] }),
      'settings.get': () => settings,
      'settings.update': () => { settings = request.params.settings; return settings },
      'access.exposure.get': () => exposure,
      'access.exposure.set': () => { exposure = { ...exposure, tailscale: request.params.tailscale, ...(request.params.mode ? { tailscale_mode: request.params.mode } : {}) }; return exposure },
      'access.tokens.list': () => ({ tokens }),
      'access.tokens.revoke': () => { const token = tokens.find((t) => t.id === request.params.token_id); if (token) token.revoked = true; return {} },
      'access.tokens.restore': () => { const token = tokens.find((t) => t.id === request.params.token_id); if (token) token.revoked = false; return {} },
      'access.tokens.delete': () => { const at = tokens.findIndex((t) => t.id === request.params.token_id); if (at >= 0) tokens.splice(at, 1); return {} },
      'access.pairing.create': () => ({ code: '482913', expires_at: new Date(Date.now() + 10 * 60_000).toISOString(), endpoints: [`wss://${DNS}:8444/ws`, 'ws://127.0.0.1:4219/ws'] }),
    }
    const handler = handlers[request.method]
    ws.send(JSON.stringify(handler
      ? { jsonrpc: '2.0', id: request.id, result: handler() }
      : { jsonrpc: '2.0', id: request.id, error: { code: -32601, message: 'method not found' } }))
  },
} })

const config = process.env.KOKO_CLIENT_CONFIG_DIR!
mkdirSync(config, { recursive: true })
writeFileSync(path.join(config, 'network-intro.json'), JSON.stringify({ choice: 'later' }))
process.env.KOKO_URL = `ws://127.0.0.1:${server.port}/ws`
process.env.KOKO_TOKEN = 'fixture'
await import('../main.tsx')
process.stdin.on('end', () => { server.stop(true); process.exit(0) })
