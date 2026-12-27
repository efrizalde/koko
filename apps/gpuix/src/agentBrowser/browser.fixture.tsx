// Dev-only fixture for the agent's browser: the dock panel and the corner view in every state, and Settings › Browser
// use. An in-process socket answers in the daemon's place. FIXTURE_MODE picks one, FIXTURE_FRAME is the page's picture.
import '../native/local-build.ts'
import { mkdirSync, readFileSync, writeFileSync } from 'node:fs'
import path from 'node:path'
import { render } from '@gpuix/react'
import { emptyThreadState } from '../../../../packages/koko-client/src/transcript.ts'
import { PROTOCOL_VERSION, type BrowserFrameResult, type BrowserStatus, type BrowserView, type Settings, type Thread } from '../../../../packages/koko-client/src/types.ts'
import { onWindowKeyDown } from '../nav/keys.ts'
import { BrowserUse } from '../settings/Browser.tsx'
import { connect, set } from '../state.ts'
import { ThemeProvider, useTheme } from '../ui.tsx'
import { BrowserCornerView } from './CornerView.tsx'
import { AgentBrowserPanel } from './Panel.tsx'

const at = '2026-12-01T02:00:00Z'
const mode = process.env.FIXTURE_MODE ?? 'watch'
const tab = (id: number, url: string, title: string) => ({ id, url, title, loading: false })
const base: BrowserView = {
  rev: 1, tabs: [tab(1, 'https://greenleaf.example/search?q=monstera', 'Results for monstera')], active: 1, driver: 'agent', busy: true, stopped: false,
  action: 'Pressed “Add to cart”', point: [0.16, 0.6], width: 1280, height: 800, touch: false, can_go_back: true, can_go_forward: false,
}
const tabs = [...base.tabs, tab(2, 'https://greenleaf.example/care', 'Plant care'), tab(3, 'http://localhost:5173/', 'My shop')]
const VIEWS: Record<string, BrowserView | null> = {
  watch: base,
  tabs: { ...base, tabs },
  drive: { ...base, tabs, driver: 'user', busy: false },
  'hand-over': { ...base, busy: false, hand_over: 'Sign in to your Greenleaf account' },
  long: { ...base, tabs: [tab(1, 'https://docs.greenleaf.example/en/latest/guides/growing/indoor/monstera-deliciosa?section=light', 'Growing Monstera deliciosa indoors: light, water and soil')], busy: false, hand_over: 'Sign in to your Greenleaf account, then open Orders and pick the one that has not arrived yet' },
  stopped: { ...base, busy: false, stopped: true },
  dialog: { ...base, driver: 'user', busy: false, dialog: { kind: 'prompt', message: 'Which size would you like?' } },
  problem: { ...base, tabs: [tab(1, 'http://localhost:5173/', '')], busy: false, problem: 'Nothing answers at localhost:5173. Start the dev server first.' },
  empty: null,
  closed: { ...base, tabs: [], active: undefined, driver: 'user', busy: false },
  phone: { ...base, width: 390, height: 844, touch: true },
}
const STATUS: BrowserStatus = { enabled: true, install: 'installed', version: '154.0.8037.92', download_bytes: 118_000_000, ready: true, open_chats: 1 }
const STATUSES: Record<string, BrowserStatus> = {
  settings: STATUS,
  'settings-off': { ...STATUS, enabled: false, install: 'missing', ready: false, open_chats: 0 },
  'settings-installing': { ...STATUS, install: 'installing', progress: 42, ready: false },
  'settings-failed': { ...STATUS, install: 'failed', error: 'The download stopped: no connection.', ready: false },
  'settings-unsupported': { ...STATUS, install: 'unsupported', ready: false },
}
const view = VIEWS[mode.replace('corner-', '').replace(/^corner$/, 'watch')] ?? null
const picture = process.env.FIXTURE_FRAME ? readFileSync(process.env.FIXTURE_FRAME).toString('base64') : ''
const frame = (): BrowserFrameResult => view ? { view, picture: { seq: 1, media_type: 'image/jpeg', data: picture, captured_at: at } } : {}
const thread = { id: 'fixture-browser', title: 'Order a plant', project_id: 'fixture', provider: { kind: 'claude-code', instance: 'default' }, status: 'running', permission_mode: 'supervised', created_at: at, updated_at: at } as unknown as Thread
const settings = { browser_use: { enabled: mode !== 'settings-off', allowed_sites: mode === 'settings' ? ['docs.rs', 'localhost'] : [], blocked_sites: mode === 'settings' ? ['ads.example'] : [] }, ask_deadlines: { enabled: true, max_seconds: 900 } } as unknown as Settings

const server = Bun.serve({ port: 0, hostname: '127.0.0.1', fetch(req, s) { if (s.upgrade(req)) return; return new Response('fixture') }, websocket: { message(ws, raw) {
  const request = JSON.parse(String(raw)), params = request.params ?? {}
  const answer = (result: unknown) => { ws.send(JSON.stringify({ jsonrpc: '2.0', id: request.id, result })) }
  switch (request.method) {
    case 'daemon.info': return answer({ protocol_version: PROTOCOL_VERSION, environment_id: 'browser-fixture', version: 'fixture' })
    case 'projects.list': return answer({ projects: [] })
    case 'threads.list': return answer({ threads: [thread] })
    case 'threads.messages.list': return answer({ messages: [] })
    case 'tasks.list': return answer({ tasks: [] })
    case 'events.subscribe': return answer({ subscription_id: 'fixture', head_seq: 0, replay_ready: true })
    case 'settings.get': return answer(settings)
    case 'settings.update': return answer({ ...settings, ...params.settings })
    case 'browser.status': case 'browser.setup': return answer(STATUSES[mode] ?? STATUS)
    // Hold a follower that has everything, as the daemon does.
    case 'browser.frame': return params.after === 1 && params.rev === view?.rev ? void setTimeout(() => answer(frame()), params.wait_ms ?? 0) : answer(frame())
    case 'browser.command': return answer(frame())
    default: return answer({})
  }
} } })
process.env.KOKO_URL = `ws://127.0.0.1:${server.port}/ws`
process.env.KOKO_TOKEN = 'fixture'
if (!process.env.KOKO_DATA_DIR) throw Error('Fixture requires an isolated data directory')
mkdirSync(process.env.KOKO_DATA_DIR, { recursive: true })
writeFileSync(path.join(process.env.KOKO_DATA_DIR, 'daemon.port'), String(server.port))
writeFileSync(path.join(process.env.KOKO_DATA_DIR, 'daemon.token'), 'fixture', { mode: 0o600 })
connect()
set({ selectedId: thread.id, threads: [thread], open: { ...emptyThreadState(), thread, loaded: true } })

function Fixture() {
  const t = useTheme()
  return <div testId="fixture-ready" style={{ display: 'flex', flexDirection: 'column', width: '100%', height: '100%', position: 'relative', backgroundColor: t.surface }}>
    {mode.startsWith('settings') ? <div style={{ display: 'flex', flexDirection: 'column', padding: 24 }}><BrowserUse /></div>
      : mode.startsWith('corner') ? <BrowserCornerView />
      : <AgentBrowserPanel thread={thread} />}
  </div>
}
const [width, height] = (process.env.FIXTURE_SIZE ?? '720x640').split('x').map(Number)
render(<ThemeProvider><Fixture /></ThemeProvider>, { title: 'Agent browser', width: width!, height: height!, focus: false, onKeyDown: onWindowKeyDown })
process.stdin.on('end', () => { server.stop(true); process.exit(0) })
process.stdin.on('close', () => { server.stop(true); process.exit(0) })
