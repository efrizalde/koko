// Standalone native fixture for Settings -> Projects: a local mock WS daemon with
// single + multi-folder + group projects, spaces, worktrees, and settings.
// Drive with `projects.shots.ts` to capture Before / After states.
import '../native/local-build.ts'
import { render } from '@gpuix/react'
import { useEffect } from 'react'
import {
  PROTOCOL_VERSION,
  PROJECT_ROOTS_EXISTING_PROJECT_FEATURE,
  PROJECT_ROOTS_FEATURE,
  PROJECT_ROOTS_LOCATE_FEATURE,
  PROJECT_ROOTS_LOCATE_MAIN_FEATURE,
  PROJECTS_CLONE_FEATURE,
  type CleanupWorktree,
  type Project,
  type ProviderStatus,
  type Settings,
  type Space,
} from '../../../../packages/koko-client/src/types.ts'
import { onWindowKeyDown } from '../nav/keys.ts'
import { setNav } from '../nav/store.ts'
import { setWindowWidth } from '../shell/layout.ts'
import { setSpacesState } from '../spaces/store.ts'
import { connect, set } from '../state.ts'
import { ThemeProvider, useTheme } from '../ui.tsx'
import { openSettingsTab, SettingsScreen } from './SettingsScreen.tsx'
import { setSettings } from './store.ts'

const now = '2026-12-30T10:00:00Z'

const spaces: Space[] = [
  { id: 'space-work', name: 'Work', color: 'blue', logo: { kind: 'initials' }, is_default: true, position: 0, created_at: now, updated_at: now },
  { id: 'space-personal', name: 'Personal', color: 'green', logo: { kind: 'initials' }, is_default: false, position: 1, created_at: now, updated_at: now },
]

let projects: Project[] = [
  {
    id: 'proj-web',
    name: 'acme-web',
    path: '/Users/alex/dev/acme-web',
    is_git: true,
    worktrees_default: true,
    worktree_seed: true,
    task_prefix: 'WEB',
    brief_in_all_threads: true,
    space_id: 'space-work',
    roots: [
      { id: 'root-tokens', alias: 'design-tokens', path: '/Users/alex/dev/design-tokens', is_git: true, access: 'read_write', status: 'ok' },
      { id: 'root-specs', alias: 'api-specs', path: '/Users/alex/docs/api-specs', is_git: false, access: 'read_only', status: 'ok' },
    ],
    roots_revision: 2,
    created_at: now,
    updated_at: now,
  },
  {
    id: 'proj-platform',
    name: 'acme-platform',
    path: '/Users/alex/dev/acme-platform',
    is_git: true,
    kind: 'group',
    members: [
      { path: 'api', name: 'api', status: 'ok' },
      { path: 'web', name: 'web', status: 'ok' },
      { path: 'shared', name: 'shared', status: 'ok' },
    ],
    worktree_copy: ['.env.local', 'scripts'],
    worktree_seed: true,
    task_prefix: 'PLAT',
    brief_in_all_threads: false,
    space_id: 'space-work',
    created_at: now,
    updated_at: now,
  },
  {
    id: 'proj-cli',
    name: 'notes-cli',
    path: '/Users/alex/dev/notes-cli',
    is_git: true,
    worktrees_default: null,
    worktree_seed: true,
    task_prefix: 'CLI',
    brief_in_all_threads: false,
    space_id: 'space-personal',
    created_at: now,
    updated_at: now,
  },
]

const worktreesByProject: Record<string, CleanupWorktree[]> = {
  'proj-web': [
    {
      path: '/Users/alex/dev/.koko-worktrees/acme-web/feat-billing',
      branch: 'feat/billing',
      thread_id: 't-1',
      thread_title: 'Add seat billing summary',
      settled: 'idle',
    },
  ],
  'proj-platform': [],
  'proj-cli': [],
}

let settings = {
  default_provider: 'claude-code',
  default_permission_mode: 'supervised',
  worktrees_default: false,
  fetch_base_branch: true,
  automatic_worktree_cleanup: false,
  generate_titles: true,
  notifications: true,
  auto_update_harnesses: false,
  auto_update_daemon: false,
  background: {},
  access: {},
  computer_use: { enabled: false, foreground: 'ask' },
  orchestration: { max_active_children: 4, lead_max_children: 4, max_depth: 2, lead_autonomy: 'propose_large', lead_workspace: 'shared', lead_push_without_asking: false, rotation_budget_tokens: 200_000 },
  tell_agents_about_koko: true,
  providers: {},
  older_after: 'seven_days',
  archive_settled_after: 'thirty_days',
  project_memory: { enabled: true },
  source_control: { writing_style: 'repository' },
  thread_cleanup: {
    'proj-web': {
      settle_after: 'two_hours',
      stop_on_settle: true,
      clean_on_settle: true,
      clean_on_archive: true,
    },
  },
} as unknown as Settings

const providers: ProviderStatus[] = [
  { kind: 'claude-code', display_name: 'Claude Code', available: true, models: [], supported_permission_modes: ['supervised'], supports_fork: true, supports_model_switch: true, instances: ['default'] },
]

const server = Bun.serve({
  port: 0,
  hostname: '127.0.0.1',
  fetch(req, s) {
    const url = new URL(req.url)
    if (url.pathname === '/ws' && s.upgrade(req)) return
    return new Response('Projects fixture', { status: 404 })
  },
  websocket: {
    message(ws, raw) {
      const request = JSON.parse(String(raw)) as { id: number; method: string; params: Record<string, any> }
      const handlers: Record<string, () => unknown> = {
        'daemon.info': () => ({
          protocol_version: PROTOCOL_VERSION,
          environment_id: 'fixture',
          machine_id: 'local',
          hostname: 'workstation',
          version: '0.27.3',
          os: 'macos',
          arch: 'arm64',
          data_dir: '/fixture',
          scopes: [],
          started_at: now,
          features: [
            PROJECT_ROOTS_FEATURE,
            PROJECT_ROOTS_LOCATE_FEATURE,
            PROJECT_ROOTS_LOCATE_MAIN_FEATURE,
            PROJECT_ROOTS_EXISTING_PROJECT_FEATURE,
            PROJECTS_CLONE_FEATURE,
          ],
        }),
        'projects.list': () => ({ projects }),
        'projects.update': () => {
          const id = request.params.project_id as string
          projects = projects.map((p) => (p.id === id ? { ...p, ...request.params } : p))
          return projects.find((p) => p.id === id)
        },
        'projects.members.status': () => ({
          members: [
            { path: 'api', name: 'api', status: 'ok', branch: 'main', detached: false, dirty_files: 0, remote_url: 'https://github.com/acme/api.git' },
            { path: 'web', name: 'web', status: 'ok', branch: 'feat/nav', detached: false, dirty_files: 2, remote_url: 'https://github.com/acme/web.git' },
            { path: 'shared', name: 'shared', status: 'ok', branch: 'main', detached: false, dirty_files: 0, remote_url: 'https://github.com/acme/shared.git' },
          ],
          agents_md: true,
          claude_md: false,
          copy_candidates: [{ name: '.env.local', is_dir: false }, { name: 'scripts', is_dir: true }],
          pending: [],
        }),
        'cleanup.worktrees': () => ({ worktrees: worktreesByProject[request.params.project_id as string] ?? [] }),
        'cleanup.worktree.usage': () => ({ total_bytes: 1_840_000_000, build_output_bytes: 620_000_000 }),
        'spaces.list': () => ({ spaces }),
        'settings.get': () => settings,
        'settings.update': () => { settings = request.params.settings; return settings },
        'providers.list': () => ({ providers }),
        'threads.list': () => ({ threads: [] }),
        'events.subscribe': () => ({ subscription_id: 'fixture', head_seq: 1, replay_ready: true }),
      }
      const handler = handlers[request.method]
      ws.send(JSON.stringify(handler
        ? { jsonrpc: '2.0', id: request.id, result: handler() }
        : { jsonrpc: '2.0', id: request.id, error: { code: -32601, message: 'method not found' } }))
    },
  },
})

process.env.KOKO_URL = `ws://127.0.0.1:${server.port}/ws`
process.env.KOKO_TOKEN = 'fixture'

setNav({ providers, settingsOpen: true, version: '0.27.3' })
setSpacesState({ supported: true, spaces })
setSettings(settings)
set({ projects, status: 'open' })
openSettingsTab('projects')

function Fixture() {
  const t = useTheme()
  useEffect(() => { void connect() }, [])
  return (
    <div testId="projects-fixture-ready" style={{ display: 'flex', flexDirection: 'column', width: '100%', height: '100%', backgroundColor: t.surface }}>
      <SettingsScreen />
    </div>
  )
}

setWindowWidth(1120)
render(<ThemeProvider><Fixture /></ThemeProvider>, { title: 'Settings - Projects', width: 1120, height: 820, focus: false, onKeyDown: onWindowKeyDown })
process.stdin.on('end', () => { server.stop(true); process.exit(0) })
process.stdin.on('close', () => { server.stop(true); process.exit(0) })
