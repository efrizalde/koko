// Dev-only fixture for remote control: another computer's screen, this computer being asked, and Settings › Remote
// control. An in-process socket plays both computers; nothing reaches a real daemon. Drive it with `screen.shots.ts`.
import '../native/local-build.ts'
import { mkdirSync, readFileSync, writeFileSync } from 'node:fs'
import path from 'node:path'
import { render } from '@gpuix/react'
import { useState } from 'react'
import { PROTOCOL_VERSION, SCREEN_CONTROL_FEATURE, type ScreenFrameResult, type ScreenPicture, type ScreenStatus } from '../../../../packages/koko-client/src/types.ts'
import { connect, set, useApp } from '../state.ts'
import { ThemeProvider, useTheme } from '../ui.tsx'
import { Button } from '../kit/Button.tsx'
import { onWindowKeyDown } from '../nav/keys.ts'
import { Toaster } from '../shell/toasts.tsx'
import { machineHub } from '../machines/index.ts'
import { RemoteControl } from '../settings/RemoteControl.tsx'
import { ScreenHost } from './Host.tsx'
import { ScreenViewer } from './Viewer.tsx'
import { closeScreen, openScreen, readScreenHost } from './store.ts'

const ago = (minutes: number) => new Date(Date.now() - minutes * 60_000).toISOString()
const base: ScreenStatus = { supported: true, enabled: true, access: 'own', watch_only: false, open_routes: false, screen_recording: 'granted', accessibility: 'granted', platform: 'macos', session: null, devices: [], visits: [] }
const devices = [{ id: 'token:1', name: "My iPhone", always: true, last_at: ago(12) }, { id: 'token:2', name: 'Studio PC', always: false, last_at: ago(60 * 26) }]
const visits = [
  { name: "My iPhone", started_at: ago(26), ended_at: ago(12), control: true, ended: 'left' as const },
  { name: 'Studio PC', started_at: ago(60 * 26 + 4), ended_at: ago(60 * 26), control: false, ended: 'stopped' as const },
  { name: 'Old laptop', started_at: ago(60 * 50), ended_at: ago(60 * 50), control: false, ended: 'denied' as const },
]
const session = (state: 'asking' | 'live', control = true) => ({ id: 'session', name: "My iPhone", state, control, started_at: ago(3), yours: false })
const HOST: Record<string, ScreenStatus> = {
  'host-off': { ...base, enabled: false },
  'host-on': { ...base, devices, visits },
  'host-new': { ...base, reason: null },
  'host-live': { ...base, devices, visits, session: session('live') },
  'host-permissions': { ...base, devices, screen_recording: 'missing', accessibility: 'missing', reason: 'macOS does not let Koko record the screen yet.' },
  'host-unsupported': { ...base, enabled: false, supported: false, platform: 'linux', reason: 'This session uses Wayland, which Koko cannot share yet. Sign in with an X11 session to use remote control.' },
  'host-remote': { ...base, access: 'ask' },
  'host-asked': { ...base, devices, visits, session: session('asking') },
  'host-asked-watch': { ...base, watch_only: true, devices, visits, session: session('asking', false) },
}
const picture = process.env.FIXTURE_SCREEN ? JSON.parse(readFileSync(process.env.FIXTURE_SCREEN, 'utf8')) as ScreenPicture : null
const VIEWER: Record<string, (seq: number) => ScreenFrameResult> = {
  'view-asking': () => ({ state: 'asking', control: true }),
  'view-live': () => ({ state: 'live', control: true, pointer: { x: 0.42, y: 0.36, shape: 'arrow' } }),
  'view-watch-only': () => ({ state: 'live', control: false, pointer: { x: 0.42, y: 0.36, shape: 'arrow' } }),
  'view-covered': () => ({ state: 'live', control: true, covered: true }),
  'view-stopped': () => ({ state: null, control: false, ended: 'stopped' }),
}
const displays = [{ id: 1, name: 'Built-in display', width: picture?.width ?? 1920, height: picture?.height ?? 1080, primary: true }, { id: 2, name: 'DELL U2723QE', width: 3840, height: 2160, primary: false }]
let mode = process.env.FIXTURE_MODE ?? 'view-live'
const log = (line: unknown) => { if (process.env.FIXTURE_LOG) writeFileSync(process.env.FIXTURE_LOG, `${JSON.stringify(line)}\n`, { flag: 'a' }) }

const server = Bun.serve({ port: 0, hostname: '127.0.0.1', fetch(req, s) { if (s.upgrade(req)) return; return new Response('fixture') }, websocket: { async message(ws, raw) {
  const request = JSON.parse(String(raw)); let result: unknown = {}, error: unknown; const params = request.params ?? {}
  switch (request.method) {
    case 'daemon.info': result = { protocol_version: PROTOCOL_VERSION, environment_id: 'screen-fixture', version: 'fixture', features: [SCREEN_CONTROL_FEATURE] }; break
    case 'projects.list': result = { projects: [] }; break
    case 'threads.list': result = { threads: [] }; break
    case 'tasks.list': result = { tasks: [] }; break
    case 'events.subscribe': result = { subscription_id: 'fixture', head_seq: 0, replay_ready: true }; break
    case 'screen.status': case 'screen.grant': result = HOST[mode] ?? base; break
    case 'screen.allow': HOST[mode] = { ...(HOST[mode] ?? base), ...params }; result = HOST[mode]; break
    case 'screen.answer': log(params); HOST[mode] = { ...HOST[mode]!, session: null }; result = HOST[mode]; break
    case 'screen.start':
      if (mode === 'view-refused') error = { code: -32001, message: 'Remote control is off there.', data: { problem: { kind: 'permission', title: "Can't connect", hint: 'Remote control is off there. Turn it on in Koko on that computer, in Settings, Remote control.' } } }
      else result = { ...session('asking'), yours: true }
      break
    case 'screen.frame': {
      const answer = VIEWER[mode]!(params.after ?? 0)
      if (params.after == null && picture && answer.state === 'live') result = { ...answer, displays, picture: { ...picture, seq: 1, whole: true } }
      else { if (params.after != null || answer.state === 'asking') await Bun.sleep(400); result = { ...answer, displays } }
      break
    }
    case 'screen.input': log(params.events); break
    case 'screen.clipboard': log(params); result = { text: 'copied there' }; break
    case 'screen.stop': log('stop'); break
  }
  ws.send(JSON.stringify({ jsonrpc: '2.0', id: request.id, ...(error ? { error } : { result }) }))
} } })
process.env.KOKO_URL = `ws://127.0.0.1:${server.port}/ws`
process.env.KOKO_TOKEN = 'fixture'
if (!process.env.KOKO_DATA_DIR) throw Error('Fixture requires an isolated data directory')
mkdirSync(process.env.KOKO_DATA_DIR, { recursive: true })
writeFileSync(path.join(process.env.KOKO_DATA_DIR, 'daemon.port'), String(server.port))
writeFileSync(path.join(process.env.KOKO_DATA_DIR, 'daemon.token'), 'fixture', { mode: 0o600 })
connect()
set({ projects: [] })

const MODES = [...Object.keys(HOST), ...Object.keys(VIEWER), 'view-refused']
function Fixture() {
  const connected = useApp((s) => s.status === 'open')
  const t = useTheme(), [selected, choose] = useState(mode)
  const pick = (name: string) => {
    mode = name
    choose(name)
    closeScreen()
    void readScreenHost()
    // The fixture's one daemon plays the other computer too.
    if (name.startsWith('view')) setTimeout(() => openScreen(machineHub().localMachineId!))
  }
  return <div testId="fixture-ready" style={{ display: 'flex', flexDirection: 'column', width: '100%', height: '100%', position: 'relative', backgroundColor: t.surface }}>
    <div style={{ display: 'flex', flexWrap: 'wrap', gap: 4, padding: 10 }}>{connected && MODES.map((name) => <Button key={name} size="sm" testId={`fixture-${name}`} variant={selected === name ? 'secondary' : 'ghost'} onClick={() => pick(name)}>{name}</Button>)}</div>
    <div style={{ flexGrow: 1, minHeight: 0, overflow: 'hidden', display: 'flex', flexDirection: 'column', alignItems: 'center' }}><div style={{ display: 'flex', flexDirection: 'column', width: 760, flexShrink: 0 }}>{selected.startsWith('host') && <RemoteControl key={selected} />}</div></div>
    <ScreenViewer />
    <ScreenHost />
    <Toaster />
  </div>
}
render(<ThemeProvider><Fixture /></ThemeProvider>, { title: 'Remote control', width: Number(process.env.FIXTURE_WIDTH ?? 1280), height: Number(process.env.FIXTURE_HEIGHT ?? 800), focus: false, onKeyDown: onWindowKeyDown })
process.stdin.on('end', () => { server.stop(true); process.exit(0) })
process.stdin.on('close', () => { server.stop(true); process.exit(0) })
