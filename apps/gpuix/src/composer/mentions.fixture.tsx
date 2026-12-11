import '../native/local-build.ts'
import { render } from '@gpuix/react'
import { mkdirSync, writeFileSync } from 'node:fs'
import { PROTOCOL_VERSION, type ProviderStatus, type Thread, type UserMessage } from '../../../../packages/koko-client/src/types.ts'
import { connect, useApp } from '../state.ts'
import { ComposerView } from '../Composer.tsx'
import { ThemeProvider, useTheme } from '../ui.tsx'
import { onWindowKeyDown } from '../nav/keys.ts'
import { patch } from './store.ts'
import { TokenText, tokenSegments } from '../transcript/InlineTokens.tsx'
import { useState } from 'react'
const now = Date.now()
const at = new Date(now).toISOString()
const hoursAgo = (h: number) => new Date(now - h * 3600_000).toISOString()
const providers = [
  { kind: 'claude-code', display_name: 'Claude Code', available: true, supported_permission_modes: ['supervised'], supports_fork: false, supports_model_switch: true, instances: ['default'], models: [
    { id: 'opus-5-5', display_name: 'Opus 5.5', is_default: true },
    { id: 'sonnet-5-5', display_name: 'Sonnet 5.5' },
  ] },
  { kind: 'codex', display_name: 'Codex', available: true, supported_permission_modes: ['supervised'], supports_fork: false, supports_model_switch: true, instances: ['default'], models: [
    { id: 'gpt-5', display_name: 'GPT-5', is_default: true },
    { id: 'gpt-5-mini', display_name: 'GPT-5 mini' },
  ] },
  { kind: 'omp', display_name: 'Oh My Pi', available: true, supported_permission_modes: ['supervised'], supports_fork: false, supports_model_switch: true, instances: ['default'], models: [
    { id: 'openai/gpt-5', display_name: 'GPT-5' },
  ] },
] as ProviderStatus[]
const projects = [
  { id: 'app', name: 'app', path: '/work/app', is_git: true, created_at: at, updated_at: at },
  { id: 'web', name: 'web', path: '/work/web', is_git: true, created_at: at, updated_at: at },
  { id: 'docs', name: 'docs', path: '/work/docs', is_git: false, created_at: at, updated_at: at },
]
const threads = [
  { id: '11111111-1111-4111-8111-111111111111', title: 'Release review', project_id: 'app', provider: { kind: 'codex', instance: 'default' }, model: 'gpt-5', cwd: '/work/app', permission_mode: 'supervised', status: 'idle', created_at: hoursAgo(5), updated_at: hoursAgo(2), last_seq: 0 },
  { id: '22222222-2222-4222-8222-222222222222', title: 'Docs pass', project_id: 'web', provider: { kind: 'claude-code', instance: 'default' }, model: 'opus-5-5', cwd: '/work/web', permission_mode: 'supervised', status: 'idle', created_at: hoursAgo(80), updated_at: hoursAgo(72), last_seq: 0 },
] as unknown as Thread[]
const pulls = [
  { number: 261, title: 'Mention pull requests, projects, and models in the composer', url: 'https://github.com/acme/app/pull/261', state: 'OPEN', head: 'feat/composer-mentions', base: 'main', is_draft: true, author: 'efrizalde', updated_at: hoursAgo(1), created_at: hoursAgo(3), additions: 2070, deletions: 174, mergeable: 'MERGEABLE', review_decision: '', checks_summary: { total: 4, passed: 3, failed: 0, pending: 1, skipped: 0 }, labels: [] },
  { number: 329, title: 'Pool usage and subscription limits across machines', url: 'https://github.com/acme/app/pull/329', state: 'OPEN', head: 'feat/pooled-usage', base: 'main', is_draft: false, author: 'efrizalde', updated_at: hoursAgo(4), created_at: hoursAgo(9), additions: 900, deletions: 120, mergeable: 'MERGEABLE', review_decision: 'APPROVED', checks_summary: { total: 5, passed: 5, failed: 0, pending: 0, skipped: 0 }, labels: [] },
  { number: 318, title: 'Let people pick Queue or Steer from the composer', url: 'https://github.com/acme/app/pull/318', state: 'OPEN', head: 'feat/composer-delivery-picker', base: 'main', is_draft: false, author: 'efrizalde', updated_at: hoursAgo(10), created_at: hoursAgo(20), additions: 400, deletions: 60, mergeable: 'MERGEABLE', review_decision: '', checks_summary: { total: 2, passed: 2, failed: 0, pending: 0, skipped: 0 }, labels: [] },
  { number: 180, title: 'Desktop polish pass', url: 'https://github.com/acme/app/pull/180', state: 'CLOSED', head: 'feat/polish', base: 'main', is_draft: false, author: 'efrizalde', updated_at: hoursAgo(50), created_at: hoursAgo(90), additions: 50, deletions: 20, mergeable: 'UNKNOWN', review_decision: '', checks_summary: { total: 0, passed: 0, failed: 0, pending: 0, skipped: 0 }, labels: [] },
]
const server = Bun.serve({ hostname: '127.0.0.1', port: 0, async fetch(req, s) {
  if (req.method === 'POST' && new URL(req.url).pathname === '/assets') { const bytes = await req.arrayBuffer(); return Response.json({ id: 'asset-1', name: req.headers.get('x-koko-filename') ?? 'file', media_type: req.headers.get('content-type') ?? 'application/octet-stream', size: bytes.byteLength }) }
  if (s.upgrade(req)) return; return new Response('fixture') }, websocket: { message(ws, raw) {
  const { id, method, params: p = {} } = JSON.parse(String(raw)); let result: unknown = {}
  switch (method) {
    case 'daemon.info': result = { protocol_version: PROTOCOL_VERSION, environment_id: 'mentions-fixture', version: 'fixture' }; break
    case 'projects.list': result = { projects }; break
    case 'threads.list': result = { threads }; break
    case 'threads.get': result = { thread: threads[0], transcript: [], pending_approvals: [], pending_questions: [], notes: '' }; break
    case 'events.subscribe': result = { subscription_id: 'fixture', head_seq: 0 }; break
    case 'providers.list': result = { providers }; break
    case 'providers.accounts.list': result = { accounts: [] }; break
    case 'providers.accounts.catalog': result = providers.find(v => v.kind === p.provider?.kind) ?? providers[0]; break
    case 'settings.get': result = { providers: {}, default_provider: 'claude-code', default_permission_mode: 'supervised' }; break
    case 'queue.list': result = { messages: [] }; break
    case 'threads.target.get': result = { target: { provider: providers[0], model: 'opus-5-5' } }; break
    case 'threads.search': {
      const q = String(p.query ?? '').toLowerCase()
      result = { threads: threads.filter(t => !q || t.title.toLowerCase().includes(q)) }
      break
    }
    case 'notes.list': result = { notes: [{ id: 'note', title: 'Release notes', project_id: 'app', scope: 'project', updated_at: at, preview: '' }] }; break
    case 'tasks.items.list': result = { tasks: [{ id: 'task', key: 'KYB-1', title: 'Release checklist', project_id: 'app', scope: 'project', status: 'todo', updated_at: at, runs: [] }] }; break
    case 'skills.list': result = { skills: [] }; break
    case 'files.search': result = { files: [] }; break
    case 'github.pr.list': result = { pull_requests: pulls, repos: [] }; break
  }
  ws.send(JSON.stringify({ jsonrpc: '2.0', id, result }))
} } })
const dir = process.env.KOKO_DATA_DIR
if (!dir) throw Error('An isolated fixture directory is required')
mkdirSync(dir, { recursive: true }); writeFileSync(dir + '/daemon.port', String(server.port)); writeFileSync(dir + '/daemon.token', 'fixture', { mode: 0o600 })
process.env.KOKO_URL = `ws://127.0.0.1:${server.port}/ws`; process.env.KOKO_TOKEN = 'fixture'
patch({ providers })
connect()
function Fixture() {
  const t = useTheme(), [sent, setSent] = useState<UserMessage | null>(null)
  const status = useApp(s => s.status)
  return <div testId="mentions-ready" style={{ display: 'flex', flexDirection: 'column', width: '100%', height: '100%', backgroundColor: t.surface, padding: 24 }}>
    <text testId="connected" style={{ color: t.text }}>{status}</text>
    <text testId="message-record" style={{ color: t.text }}>{JSON.stringify(sent)}</text>
    <div style={{ flexGrow: 1 }} />
    {sent && <div testId="sent-bubble" style={{ alignSelf: 'flex-end', maxWidth: 640, padding: 12, marginBottom: 12 }}><TokenText segments={tokenSegments(sent.parts) ?? []} /></div>}
    <ComposerView draftKey="mentions" projectId="app" provider={{ kind: 'claude-code', instance: 'default' }} providers={providers} accounts={[]} mode="supervised" onModeChange={() => {}} catalogLoading={false} onReloadModels={async () => {}} onSend={async message => { setSent(message) }} />
  </div>
}
render(<ThemeProvider><Fixture /></ThemeProvider>, { title: 'Mentions verification', width: 1280, height: 820, focus: false, onKeyDown: onWindowKeyDown })
process.stdin.on('end', () => { server.stop(true); process.exit(0) })
