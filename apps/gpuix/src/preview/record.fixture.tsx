// Preview recording surfaces with a stand-in page host: this VM has no WPE
// build, so the fixture mocks the web host (snapshots render a demo page
// frame with ffmpeg) and drives the real recorder, chrome, and strip. The
// in-page overlays themselves need a real host; what is captured here is the
// Koko chrome around them.
import '../native/local-build.ts'
import { mock } from 'bun:test'
import { render } from '@gpuix/react'
import { useState } from 'react'

if (!process.env.KOKO_DATA_DIR?.includes('gpuix-scratch')) throw Error('Scratch data required')

let frameNo = 0
const listeners = new Set<(event: never) => void>()
const emit = (event: Record<string, unknown>) => { for (const listener of listeners) (listener as (e: unknown) => void)(event) }
const fakeHost = {
  available: true,
  unavailableReason: null,
  surfaceLibrary: null,
  placement: () => undefined,
  createDocument: () => 1,
  create: (id: string) => { queueMicrotask(() => { emit({ id, type: 'created', generation: 1 }); emit({ id, type: 'loaded', generation: 1 }) }); return 1 },
  place: () => {}, hide: () => {}, releaseFocus: () => {}, probe: () => {}, present: () => {}, post: () => {}, send: () => {}, sendMcp: () => {},
  snapshot: (id: string, file: string, token: number) => {
    frameNo++
    const hue = 200 + (frameNo % 5) * 12
    Bun.spawnSync(['ffmpeg', '-y', '-loglevel', 'error', '-f', 'lavfi', '-i', `color=c=0x2b3a4a:s=880x520`, '-vf', `drawbox=x=60:y=60:w=300:h=44:color=0x3386d6:t=fill,drawbox=x=60:y=130:w=180:h=36:color=0xf1f0ea:t=fill,drawtext=text='Demo page frame ${frameNo}':x=70:y=72:fontsize=20:fontcolor=white,drawtext=text='Sign in':x=95:y=140:fontsize=16:fontcolor=black,hue=h=${hue}`, '-frames:v', '1', file])
    queueMicrotask(() => emit({ id, type: 'snapshot', token, ok: true, path: file, width: 880, height: 520 }))
  },
  theme: () => {}, navigate: () => {}, action: () => {}, destroy: () => {}, optionMenu: () => {}, contextMenu: () => {},
  documents: () => ['preview:record-thread'],
  focus: () => {},
  frame: () => Promise.resolve('ready'),
  snapshotRect: () => Promise.reject(new Error('not in fixture')),
  capturePointer: () => () => {},
  occlusion: () => {},
  subscribe: (listener: (event: never) => void) => { listeners.add(listener); return () => { listeners.delete(listener) } },
}
mock.module('../native/webview.ts', () => ({ webHost: fakeHost, webDocument: () => '', mcpDocument: () => '' }))

const state = await import('../state.ts')
const initialState = state.getState()
const thread = { id: 'record-thread', project_id: 'project', cwd: '/work/project', title: 'Recording demo' }
const project = { id: 'project', name: 'Project', path: '/work/project' }
mock.module('../state.ts', () => ({
  ...state,
  localClient: () => null,
  threadClient: () => { throw new Error('offline') },
  machineOfThreadId: () => undefined,
  getState: () => ({ ...initialState, threads: [thread], projects: [project], selectedId: thread.id }),
}))

const { setPreview } = await import('./store.ts')
setPreview(thread.id, {
  entries: [{ kind: 'server', address: 'http://localhost:5173/', url: 'http://localhost:5173/', title: 'Demo page' }],
  index: 0, load: { phase: 'ready' }, loading: false, pageTitle: 'Demo page',
})

const { PreviewChrome } = await import('./Chrome.tsx')
const { RecordStrip } = await import('./RecordBar.tsx')
const { ThemeProvider, useTheme, Label, ink } = await import('../ui.tsx')
const { onWindowKeyDown } = await import('../nav/keys.ts')

function FakePage() {
  const t = useTheme()
  const [clicks, setClicks] = useState(0)
  const press = () => {
    setClicks(n => n + 1)
    emit({ id: 'preview:record-thread', type: 'frameMessage', data: { kind: 'record', event: { t: 0, kind: 'click', x: 150, y: 148, button: 0 } } })
  }
  return <div testId="record-fake-page" style={{ flexGrow: 1, minHeight: 0, backgroundColor: t.variant === 'dark' ? '#2b3a4a' : '#eef3f8', padding: 28, display: 'flex', flexDirection: 'column', gap: 14 }}>
    <Label color={ink(t, 0.95)} size={20} weight={600}>Demo page</Label>
    <Label color={t.textSecondary} size={13}>A stand-in page so the recording chrome can be captured on this VM.</Label>
    <div testId="record-fake-signin" role="button" tabIndex={0} onClick={press} style={{ display: 'flex', alignItems: 'center', justifyContent: 'center', width: 180, height: 36, borderRadius: 8, backgroundColor: t.link, cursor: 'pointer' }}>
      <Label color="#ffffff" size={13} weight={500}>{clicks ? `Clicked ${clicks}×` : 'Sign in'}</Label>
    </div>
    <Label color={t.textSecondary} size={12}>Password field below: its keys stay hidden in recordings.</Label>
    <div style={{ width: 260, height: 32, borderRadius: 6, borderWidth: 1, borderColor: t.surfaceDivider, backgroundColor: t.surface, display: 'flex', alignItems: 'center', paddingLeft: 8 }}>
      <Label color={t.textSecondary} size={13}>••••••••</Label>
    </div>
  </div>
}

function Fixture() {
  const t = useTheme()
  return <div testId="record-ready" style={{ display: 'flex', flexDirection: 'column', width: '100%', height: '100%', backgroundColor: t.surface }}>
    <PreviewChrome threadId={thread.id} />
    <RecordStrip threadId={thread.id} />
    <FakePage />
  </div>
}

render(<ThemeProvider><Fixture /></ThemeProvider>, { title: 'Preview recording verification', width: 1280, height: 820, focus: false, onKeyDown: onWindowKeyDown })
process.stdin.on('end', () => process.exit(0))
