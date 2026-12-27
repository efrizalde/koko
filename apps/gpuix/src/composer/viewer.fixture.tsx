// Native desktop preview with in-memory data. Launch through scripts/composer-viewer.ts.
import '../native/local-build.ts'
import { render } from '@gpuix/react'
import { writeFileSync } from 'node:fs'
import { join, basename } from 'node:path'
import { KokoClient } from '../../../../packages/koko-client/src/client.ts'
import { emptyThreadState, type Block } from '../../../../packages/koko-client/src/transcript.ts'
import type { ProviderStatus, QueuedMessage, RuntimeTask, SessionTarget, Thread, ThreadEvent, UserMessage } from '../../../../packages/koko-client/src/types.ts'
import { App } from '../App.tsx'
import { connect, getState, selectDraft, set, useApp } from '../state.ts'
import { recordFirstInstall } from '../platform/whatsNew.ts'
import { INTRO_FILE } from '../machines/intro.ts'
import { setNav } from '../nav/store.ts'
import { onWindowKeyDown } from '../nav/keys.ts'
import { Button } from '../kit/Button.tsx'
import { Label, ThemeProvider, useMaterial, useTheme } from '../ui.tsx'
import { sampleSchedule } from '../requests/scheduleSample.ts'
import { setAppearance } from '../settings/appearance.ts'
import { openSettings } from '../settings/SettingsScreen.tsx'
import { patch } from './store.ts'

const dir = process.env.KOKO_DATA_DIR
if (!dir || !basename(dir).startsWith('koko-composer-viewer-') || process.env.KOKO_CLIENT_CONFIG_DIR !== dir ||
    process.env.KOKO_GPUIX_CREDENTIALS_DIR !== dir || process.env.KOKO_URL !== 'ws://127.0.0.1:1/ws') {
  throw Error('Run bun scripts/composer-viewer.ts in apps/gpuix')
}
recordFirstInstall()
writeFileSync(join(dir, INTRO_FILE), JSON.stringify({ choice: 'later' }))
const at = new Date().toISOString()
const project = { id: 'project', name: 'koko', path: dir, is_git: true, brief_in_all_threads: false, created_at: at, updated_at: at }
const provider = { kind: 'claude-code', instance: 'default' } as const
const providers: ProviderStatus[] = [{
  kind: provider.kind, display_name: 'Claude Code', available: true, instances: ['default', 'work'],
  supported_permission_modes: ['supervised', 'accept-edits', 'auto', 'full-access'],
  supports_model_switch: true, supports_effort_switch: true, supports_fork: false,
  models: ['Opus 5.5', 'Sonnet 4.6'].map(id => ({ id, display_name: id, efforts: ['low', 'medium', 'high'] })),
}]
const accounts = providers[0].instances.map(instance => ({
  provider: { ...provider, instance }, name: instance === 'default' ? 'CLI account' : 'Work',
  status: 'signed_in' as const, is_default: instance === 'default', managed: instance !== 'default', projects: [], can_sign_out: false,
}))
const limits = accounts.map(({ provider }, i) => ({
  provider: provider.kind, instance: provider.instance, limits: [
    { name: '5 hours', used_percent: i ? 87 : 38, window_minutes: 300, resets_at: null },
    { name: 'Weekly', used_percent: i ? 45 : 64, window_minutes: 10080, resets_at: null },
  ],
}))
const scenarios = ['Question', 'Multiple', 'Chat', 'Running', 'Activity', 'Schedule', 'Diff'] as const
type Scenario = typeof scenarios[number]
const question = { title: 'Which builds should I compare?', options: ['Latest and previous release', 'Current branch and main'] }
const diff = ['```diff', '--- a/apps/gpuix/src/Composer.tsx', '+++ b/apps/gpuix/src/Composer.tsx',
  '@@ -901,2 +901,2 @@', '-const MIN_ROWS = 2', '+const MIN_ROWS = 1', ' const LINE_HEIGHT = 19.6',
  '@@ -908 +908 @@', '-const radius = 20', '+const radius = 14', '```'].join('\n')
let thread: Thread
let target: SessionTarget
let queue: QueuedMessage[] = []
let tasks: RuntimeTask[] = []
let schedule: ReturnType<typeof sampleSchedule> | undefined
let seq = 0
function show(scene: Scenario) {
  const id = 'demo-' + ++seq
  target = { provider, model: 'Opus 5.5', effort: 'high' }
  thread = { ...target, id, project_id: project.id, title: 'Windows chat frame pacing', permission_mode: 'supervised',
    status: scene === 'Chat' || scene === 'Diff' ? 'idle' : 'running', interaction_mode: 'plan', last_seq: 3, created_at: at, updated_at: at } as Thread
  const turnId = 'turn-' + id
  const questions = scene === 'Multiple' ? [question, { title: 'What should I measure?', options: ['Frame time', 'Memory', 'Both'] }] : [question]
  const text = scene === 'Diff' ? 'Here are the changes to the composer.\n\n' + diff :
    'I’ll compare the same conversation in both builds and record the time between frames.\n\n**What I’ll check**\n\n- Scrolling up while new messages arrive\n- Returning to the latest response\n- Typing in the composer while the conversation moves behind it'
  const scrollSample = scene === 'Chat' ? Array.from({ length: 8 }, (_, i) =>
    '\n\n### Pass ' + (i + 1) + '\n\n' + text).join('') : ''
  const blocks: Block[] = [
    { kind: 'turn_end', at, id: 'end', seq: 1, turnId: 'previous', stopReason: 'completed', usage: { input_tokens: 6000, output_tokens: 3240, cache_read_tokens: 32000, cache_write_tokens: 2000 }, costUsd: null, durationMs: 1000, terminalMessageId: null, error: null },
    { kind: 'user', id: 'u', turnId, at, seq: 2, message: { parts: [{ type: 'text', text: 'Can you compare scrolling performance on Windows while a response is streaming?' }] } },
    { kind: 'assistant', id: 'a', messageId: 'a', segment: 0, turnId, at, seq: 3, origin: { kind: 'root' }, text: text + scrollSample, thinking: '', complete: true },
  ]
  queue = scene === 'Activity' ? [{ id: 'follow', thread_id: id, message: { parts: [{ type: 'text', text: 'Run the Windows checks after that.' }] } }] : []
  tasks = scene === 'Activity' ? ['pnpm typecheck', 'bun test'].map((title, i) => ({
    id: 'task-' + i, thread_id: id, origin_turn_id: turnId, started_seq: 1, updated_seq: 1,
    kind: 'process', title, status: 'running', backgrounded: true, stats: {}, capabilities: { stop: true, background: true },
    started_at: new Date(Date.now() - 48000 + i * 26000).toISOString(), updated_at: at,
  })) : []
  schedule = scene === 'Schedule' ? sampleSchedule() : undefined
  if (schedule?.proposal) schedule.proposal.thread_id = id
  setNav({ page: 'home' })
  set({ status: 'open', listsLoaded: true, threads: [thread], projects: [project], selectedId: id, open: {
    ...emptyThreadState(), thread, loaded: true, blocks, providerUsage: { context: { used_tokens: 64000, window_tokens: 200000 }, limits: limits[0].limits },
    pendingQuestions: scene === 'Question' || scene === 'Multiple' ? [{ id, questions }] : [],
  } })
}

// Intercept the client inside this standalone process. No desktop action here reaches a daemon.
KokoClient.prototype.connect = () => {}
const listeners = new Set<(event: ThreadEvent) => void>()
KokoClient.prototype.subscribeEvents = (options, handler) => {
  if (options.include_tool_output === false) listeners.add(handler)
  return { unsubscribe() { listeners.delete(handler) }, setPaused() {}, lastSeq: 0 }
}
KokoClient.prototype.call = (async (method: string, params: Record<string, unknown> = {}) => {
  const { open } = getState()
  switch (method) {
    case 'providers.list': return { providers }
    case 'providers.accounts.list': return { accounts }
    case 'providers.accounts.catalog': return providers[0]
    case 'usage.limits': return { providers: [limits[0]], accounts: limits }
    case 'settings.get': return { providers: {}, default_provider: provider.kind, default_permission_mode: 'supervised' }
    case 'git.branches': return {
      current: 'main',
      branches: ['main', 'perf/windows-chat-frame-pacing', 'design/compact-composer'].map((name, i) => ({
        name, is_current: i === 0, committed_at: Math.floor(Date.now() / 1000) - i * 3600,
      })),
    }
    case 'files.search': return { files: ['src/composer/Composer.tsx', 'src/requests/ScheduleCard.tsx', 'README.md']
      .filter(file => file.toLowerCase().includes(String(params.query ?? '').toLowerCase())) }
    case 'skills.list': return { skills: [
      { name: 'review-ui', display_name: 'Review UI', path: join(dir, 'review-ui', 'SKILL.md'), scope: 'user', enabled: true, description: 'Review an interface change' },
      { name: 'check-performance', display_name: 'Check performance', path: join(dir, 'check-performance', 'SKILL.md'), scope: 'user', enabled: true, description: 'Compare frame times across builds' },
    ] }
    case 'projects.list': return { projects: [project] }
    case 'threads.list': return { threads: [thread] }
    case 'threads.get': return { thread, transcript: [], pending_approvals: [], notes: '' }
    case 'threads.target.set': target = params.target as SessionTarget
      // fall through
    case 'threads.target.get': return { target, effective_permission_mode: thread.permission_mode, account_override: false }
    case 'threads.answer':
      set({ open: { ...open, pendingQuestions: [] } })
      return {}
    case 'threads.create':
      thread = { ...thread, ...params, id: String(params.thread_id ?? crypto.randomUUID()), title: 'New chat', status: 'idle' }
      target = { provider: thread.provider, model: thread.model, effort: thread.effort }
      set({ threads: [thread] })
      return thread
    case 'threads.update':
    case 'threads.interrupt':
      thread = { ...thread, ...(method === 'threads.interrupt' ? { status: 'idle' as const } : params) }
      set({ threads: [thread], open: { ...open, thread } })
      return thread
    case 'threads.steer':
    case 'threads.send': {
      const id = crypto.randomUUID()
      set({ open: { ...open, blocks: [...open.blocks, { kind: 'user', turnId: id, id, at: new Date().toISOString(), seq: open.blocks.length + 1, message: params.message as UserMessage }] } })
      return {}
    }
    case 'subagents.messages': return []
    case 'tasks.list': return { tasks }
    case 'tasks.stop': {
      const row = tasks.find(t => t.id === params.task_id)
      if (!row) return {}
      tasks = tasks.filter(t => t !== row)
      const event: ThreadEvent = {
        kind: 'runtime_task_completed', thread_id: row.thread_id, seq: ++seq, at: new Date().toISOString(),
        task: { ...row, status: 'stopped', updated_seq: seq },
      }
      for (const listener of listeners) listener(event)
      return {}
    }
    case 'queue.list': return { messages: queue }
    case 'queue.add':
    case 'queue.update':
      queue = [...queue.filter(q => q.id !== params.id), params as unknown as QueuedMessage]
      return {}
    case 'queue.remove':
      queue = queue.filter(q => q.id !== params.id)
      return {}
    case 'schedules.list': return { schedules: schedule ? [schedule] : [] }
    case 'schedules.preview': return { times: [new Date(Date.now() + 3600000).toISOString()] }
    case 'schedules.update':
      if (schedule) schedule = { ...schedule, ...params.draft as object }
      return schedule
    case 'schedules.approve': {
      const approved = { ...schedule, proposal: null }
      schedule = undefined
      return approved
    }
    case 'schedules.delete':
      schedule = undefined
      return {}
    default: return { files: [], messages: [], threads: [], updates: [], machines: [], sessions: [], entries: [], requests: [], accounts: [],
      worktrees: [], terminals: [], forwards: [], queued: [], items: [], approvals: [], notes: [], skills: [] }
  }
}) as typeof KokoClient.prototype.call
await connect()
patch({ providers, accounts })
show('Question')
setAppearance({ theme: 'dark' })

function Viewer() {
  const t = useTheme(), fills = useMaterial()
  const selected = useApp(s => s.selectedId)
  return <div style={{ display: 'flex', flexDirection: 'column', width: '100%', height: '100%', backgroundColor: fills.frame }}>
    <div style={{ display: 'flex', flexWrap: 'wrap', alignItems: 'center', gap: 4, padding: 6, flexShrink: 0, backgroundColor: t.surface }}>
      <Label size={12} weight={600} color={t.textSecondary}>Local preview</Label>
      {scenarios.map(scene => <Button key={scene} size="sm" testId={'view-' + scene} onClick={() => show(scene)}>{scene}</Button>)}
      <Button size="sm" testId="view-new" onClick={() => selectDraft(project.id, 'thread')}>New chat</Button>
      <div style={{ flexGrow: 1 }} />
      <Button size="sm" testId="view-shape" onClick={() => openSettings({ tab: 'appearance', section: 'composer-style' })}>Composer style</Button>
      <Button size="sm" testId="view-theme" onClick={() => setAppearance({ theme: t.variant === 'dark' ? 'light' : 'dark' })}>{t.variant === 'dark' ? 'Light' : 'Dark'}</Button>
    </div>
    <App key={selected ?? 'draft'} />
  </div>
}
render(<ThemeProvider><Viewer /></ThemeProvider>, { title: 'Koko · Composer styles', width: 1280, height: 820, focus: process.env.GPUIX_BACKGROUND !== '1', onKeyDown: onWindowKeyDown })
