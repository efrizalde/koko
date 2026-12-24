// Response images on Windows paths: the real app (`main.tsx`) against one loopback fixture daemon whose thread has a reply
// with a Markdown image and a Read of the same file. Its `/threads/{id}/image` route answers like kokod: the `preview` flag
// is a boolean, so `preview=1` is refused with a 400 (what desktop builds up to 0.1.9 sent) unless IMAGES_LENIENT=1, the
// fixed daemon. The first Read only has its saved result. Both images use the app icon, so the paths shown are made up. Run by `images.shots.ts`.
import { mkdirSync, readFileSync, writeFileSync } from 'node:fs'
import path from 'node:path'
import { PROTOCOL_VERSION } from '../../../../packages/koko-client/src/types.ts'

for (const key of ['KOKO_DATA_DIR', 'KOKO_CLIENT_CONFIG_DIR']) {
  if (!process.env[key]) throw Error(`Images fixture requires ${key}`)
}

const now = Date.now()
const at = new Date(now).toISOString()
const ago = (minutes: number) => new Date(now - minutes * 60_000).toISOString()
export const SHOT = 'C:\\Users\\sam\\AppData\\Local\\Temp\\shots\\checkout-dark.png'
const hash = 'a'.repeat(64)
const png = readFileSync(path.join(import.meta.dir, '../../packaging/icons/icon.png'))
const lenient = process.env.IMAGES_LENIENT === '1'

const project = { id: 'fixture-project', name: 'acme-web', path: 'C:\\fixture\\acme-web', is_git: true, brief_in_all_threads: false, created_at: ago(600), updated_at: ago(1) }
const thread = { id: 'fixture-thread', project_id: project.id, title: 'Screenshot the checkout page', provider: { kind: 'claude-code', instance: 'default' }, permission_mode: 'supervised', status: 'idle', cwd: project.path, pinned: false, created_at: ago(30), updated_at: ago(1), last_seq: 5 }
const transcript = [
  { role: 'user', id: 'u1', turn_id: 't1', seq: 1, at: ago(6), message: { parts: [{ type: 'text', text: 'Take a screenshot of the checkout page and show it to me.' }] } },
  { role: 'tool_call', turn_id: 't1', seq: 2, at: ago(5), origin: { kind: 'root' }, is_error: false, complete: true, call: { id: 'read-1', name: 'Read', input: { file_path: SHOT } }, output: { content: [{ type: 'image', data: { koko_media: { hash, mime: 'image/png', size: png.length } } }] } },
  { role: 'tool_call', turn_id: 't1', seq: 2.5, at: ago(5), origin: { kind: 'root' }, is_error: false, complete: true, call: { id: 'read-2', name: 'Read', input: { file_path: SHOT.replace('dark', 'light') } }, output: 'Read image (1024x1024)' },
  { role: 'assistant', id: 'a1', turn_id: 't1', seq: 3, at: ago(4), origin: { kind: 'root' }, text: `Here is the checkout page in dark mode:\n\n![Checkout, dark](${SHOT.replaceAll('\\', '/')})\n\nThe totals line up after the coupon fix.`, complete: true },
  { role: 'turn_summary', turn_id: 't1', seq: 4, at: ago(3), stop_reason: 'end_turn', usage: { input_tokens: 1200, output_tokens: 300, cache_read_tokens: 0, cache_write_tokens: 0 }, duration_ms: 60000, terminal_message_id: 'a1' },
]
let settings: Record<string, unknown> = {
  default_provider: 'claude-code', default_permission_mode: 'supervised', worktrees_default: false, generate_titles: true, notifications: false,
  auto_update_harnesses: false, check_harness_versions: false, auto_update_daemon: false, providers: {},
  background: { session_idle_minutes: 10, max_idle_sessions: 4, terminal_idle_minutes: 60, daemon_idle_exit_minutes: 0, save_power_on_battery: false, keep_awake_while_working: false, prewarm_first_turn: true },
  access: { tailscale: false }, computer_use: { enabled: false, foreground: 'ask', show_cursor: false },
}

const server = Bun.serve({ port: 0, hostname: '127.0.0.1', fetch(req, s) {
  const url = new URL(req.url)
  if (url.pathname === '/ws' && s.upgrade(req)) return
  if (url.pathname === `/assets/${hash}` || url.pathname === `/assets/${hash}/thumb`) return new Response(png, { headers: { 'content-type': 'image/png' } })
  if (url.pathname === `/threads/${thread.id}/image`) {
    if (url.searchParams.get('path') === SHOT) return new Response('missing', { status: 404 })
    const preview = url.searchParams.get('preview')
    const accepted = preview === null || preview === 'true' || preview === 'false' || (lenient && (preview === '1' || preview === '0'))
    if (!accepted) return new Response('Failed to deserialize query string: preview: provided string was not `true` or `false`', { status: 400 })
    return new Response(png, { headers: { 'content-type': 'image/png' } })
  }
  return new Response('Images fixture', { status: 404 })
}, websocket: {
  message(ws, raw) {
    const request = JSON.parse(String(raw)) as { id: number; method: string; params: Record<string, any> }
    const handlers: Record<string, () => unknown> = {
      'daemon.info': () => ({ protocol_version: PROTOCOL_VERSION, environment_id: 'studio', machine_id: 'studio', hostname: 'Studio', version: '0.1.9', os: 'windows', arch: 'x86_64', data_dir: '/fixture', scopes: [], started_at: at, features: [] }),
      'projects.list': () => ({ projects: [project] }),
      'threads.list': () => ({ threads: request.params.parent_thread_id ? [] : [thread] }),
      'threads.get': () => ({ thread, transcript, pending_approvals: [], next_before_seq: null }),
      'threads.messages.list': () => ({ messages: [] }),
      'threads.target.get': () => ({ target: { provider: thread.provider }, account_override: false, effective_permission_mode: 'supervised' }),
      'events.subscribe': () => ({ subscription_id: 'fixture', head_seq: 5, replay_ready: true }),
      'tasks.list': () => ({ tasks: [] }),
      'tasks.items.list': () => ({ tasks: [] }),
      'notes.list': () => ({ notes: [] }),
      'terminals.list': () => ({ terminals: [] }),
      'spaces.list': () => ({ spaces: [] }),
      'outbox.list': () => ({ items: [] }),
      'settings.get': () => settings,
      'settings.update': () => { settings = request.params.settings; return settings },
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
process.env.KOKO_GPUIX_THREAD = thread.id
await import('../main.tsx')
process.stdin.on('end', () => { server.stop(true); process.exit(0) })
