import '../native/local-build.ts'
import { render } from '@gpuix/react'
import { mkdirSync, writeFileSync } from 'node:fs'
import type { Block } from '../../../../packages/koko-client/src/transcript.ts'
import { PROTOCOL_VERSION, type ApprovalRequest, type Thread } from '../../../../packages/koko-client/src/types.ts'
import { ActivityScope } from '../composer/ActivitySlot.tsx'
import { patch } from '../composer/store.ts'
import { ComposerView } from '../Composer.tsx'
import { Button } from '../kit/Button.tsx'
import { onWindowKeyDown } from '../nav/keys.ts'
import { connect, getState, set, useApp } from '../state.ts'
import { ThreadRequests } from '../transcript/Requests.tsx'
import { Label, ThemeProvider, useTheme } from '../ui.tsx'

// Drives the real request stack with the tool calls Claude Code sends, as the daemon stores them.
const at = new Date().toISOString()
const thread = { id: 'demo', title: 'Plan', project_id: 'project', provider: { kind: 'claude-code', instance: 'default' }, permission_mode: 'supervised', status: 'running', created_at: at, updated_at: at, last_seq: 0 } as unknown as Thread
let seq = 0
const base = () => ({ turnId: 'turn', at, seq: ++seq })
const call = (name: string, input: object, output: unknown = null) => ({ ...base(), kind: 'tool', id: `tool:${seq}`, origin: { kind: 'root' }, call: { id: String(seq), name, input }, stream: '', output, isError: false, complete: true }) as unknown as Block
const create = (id: number, subject: string, activeForm: string) => call('TaskCreate', { subject, description: subject, activeForm }, { content: `Task #${id} created successfully: ${subject}`, structured: { task: { id: String(id), subject } } })
const update = (id: number, status: string) => call('TaskUpdate', { taskId: String(id), status })
const user = () => ({ ...base(), kind: 'user', id: `user:${seq}`, message: { parts: [{ type: 'text', text: 'Go' }] } }) as unknown as Block

const short: [string, string][] = [
  ['Read how each harness reports its plan', 'Reading how each harness reports its plan'],
  ['Build one shared reader for the client', 'Building one shared reader for the client'],
  ['Show the checklist above the composer', 'Showing the checklist above the composer'],
  ['Check that a step whose words run past the width of the card wraps onto a second line instead of being cut off where nobody can read it', 'Checking that long steps wrap'],
  ['Compare both themes', 'Comparing both themes'],
]
const show = (blocks: Block[], status = 'running') => set({ selectedId: 'demo', open: { ...getState().open, thread: { ...thread, status } as Thread, blocks, pendingApprovals: [], pendingQuestions: [] } })
const plan = (items: [string, string][], done: number, running = true) => [user(), ...items.map(([text, active], i) => create(i + 1, text, active)),
  ...items.slice(0, done).map((_, i) => update(i + 1, 'completed')), ...(running && done < items.length ? [update(done + 1, 'in_progress')] : [])]
let done = 2
const long = Array.from({ length: 14 }, (_, i): [string, string] => [`Move screen ${i + 1} to the new layout`, `Moving screen ${i + 1} to the new layout`])
let queue: object[] = []
const queued = (on: boolean) => {
  queue = on ? [{ id: 'follow', thread_id: 'demo', message: { parts: [{ type: 'text', text: 'Run the Windows checks after that.' }] } }] : []
  patch({ queued: { demo: queue } } as never)
}
const approval = { id: 'approval', thread_id: 'demo', turn_id: 'turn', tool_name: 'Bash', input: { command: 'pnpm typecheck' }, summary: 'bash: pnpm typecheck', suggestions: [], created_at: at } as unknown as ApprovalRequest

// The stack reads its queue, tasks and target from a daemon; this one answers with nothing else going on.
const server = Bun.serve({ hostname: '127.0.0.1', port: 0, fetch: (req, s) => s.upgrade(req) ? undefined : new Response('fixture'), websocket: { message(ws, raw) {
  const { id, method } = JSON.parse(String(raw))
  const result = {
    'daemon.info': { protocol_version: PROTOCOL_VERSION, environment_id: 'plan', version: 'fixture' },
    'projects.list': { projects: [] }, 'threads.list': { threads: [thread] }, 'events.subscribe': { subscription_id: 'fixture', head_seq: 0 },
    'threads.get': { thread, transcript: [], pending_approvals: [], pending_questions: [], notes: '' },
    'providers.list': { providers: [] }, 'providers.accounts.list': { accounts: [] }, 'usage.limits': { providers: [], accounts: [] },
    'settings.get': { providers: {}, default_provider: 'claude-code', default_permission_mode: 'supervised' },
    'queue.list': { messages: queue }, 'threads.target.get': { target: thread, effective_permission_mode: 'supervised', account_override: false },
    'threads.messages.list': { messages: [] }, 'tasks.list': { tasks: [] }, 'tasks.items.list': { tasks: [] }, 'notes.list': { notes: [] }, 'skills.list': { skills: [] }, 'schedules.list': { schedules: [] },
  }[method as string] ?? {}
  ws.send(JSON.stringify({ jsonrpc: '2.0', id, result }))
} } })
const dir = process.env.KOKO_DATA_DIR
if (!dir) throw Error('An isolated fixture directory is required')
mkdirSync(dir, { recursive: true }); writeFileSync(dir + '/daemon.port', String(server.port)); writeFileSync(dir + '/daemon.token', 'fixture', { mode: 0o600 })
process.env.KOKO_URL = `ws://127.0.0.1:${server.port}/ws`; process.env.KOKO_TOKEN = 'fixture'
connect()

function Fixture() {
  const connected = useApp(s => s.status) === 'open'
  const t = useTheme()
  return <ActivityScope enabled>
    <div style={{ width: '100%', height: '100%', display: 'flex', flexDirection: 'column', backgroundColor: t.surface, padding: 16 }}>
      <div style={{ display: 'flex', gap: 4, flexWrap: 'wrap' }}>
        {connected && <text testId="connected" style={{ color: t.text }}>Ready</text>}
        <Button size="sm" testId="start" onClick={() => { done = 2; show(plan(short, done)) }}>Start</Button>
        <Button size="sm" testId="advance" onClick={() => { const blocks = getState().open.blocks; show([...blocks, update(done + 1, 'completed'), ...(done + 1 < short.length ? [update(done + 2, 'in_progress')] : [])]); done++ }}>Advance</Button>
        <Button size="sm" testId="long" onClick={() => show(plan(long, 9))}>Long</Button>
        <Button size="sm" testId="queue" onClick={() => queued(true)}>Queue</Button>
        <Button size="sm" testId="unqueue" onClick={() => queued(false)}>Unqueue</Button>
        <Button size="sm" testId="approve" onClick={() => set({ open: { ...getState().open, pendingApprovals: [approval] } })}>Approval</Button>
        <Button size="sm" testId="end" onClick={() => show(getState().open.blocks, 'idle')}>End</Button>
        <Button size="sm" testId="next-turn" onClick={() => show([...getState().open.blocks, { ...user(), turnId: 'turn-2' } as Block])}>Next turn</Button>
      </div>
      <div style={{ display: 'flex', flexDirection: 'column', gap: 10, paddingTop: 20 }}>
        {Array.from({ length: 14 }, (_, i) => <Label key={i} color={t.text} size={14} lineHeight={22}>The conversation runs on behind the checklist and the editor.</Label>)}
      </div>
      <div style={{ display: 'flex', flexDirection: 'column', position: 'absolute', left: 16, right: 16, bottom: 16 }}>
        <ThreadRequests />
        <ComposerView running canSteer onStop={() => {}} draftKey="demo" currentThreadId="demo" provider={{ kind: 'claude-code', instance: 'default' }} providers={[]} accounts={[]}
          mode="supervised" onModeChange={() => {}} catalogLoading={false} onReloadModels={async () => {}} onSend={async () => {}} />
      </div>
    </div>
  </ActivityScope>
}
render(<ThemeProvider><Fixture /></ThemeProvider>, { title: 'Plan strip', width: Number(process.env.PLAN_WIDTH ?? 768), height: 620, focus: false, onKeyDown: onWindowKeyDown })
process.stdin.on('end', () => { server.stop(true); process.exit(0) })
