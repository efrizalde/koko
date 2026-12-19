// Native fixture for Koko Pals (#248): the sidebar's Pals section beside a Pal's settings drawer, from fixed Pals. No daemon is
// touched (the drawer's saved memories wait on a connection). `PALS_FIXTURE=sidebar|drawer|both` (default both) picks what
// shows; `PALS_FIXTURE_PAGE` deep-links the drawer (memory, model, lifecycle…). Capture with `pals.shots.ts`.
import '../native/local-build.ts'
import { render } from '@gpuix/react'
import type { Pal, PalPreset } from '../../../../packages/koko-client/src/types.ts'
import { set } from '../state.ts'
import { setNav } from '../nav/store.ts'
import { ThemeProvider, useTheme } from '../ui.tsx'
import { PalSettingsView } from './PalSettings.tsx'
import { PalsSection } from './PalsSection.tsx'
import { setPalsState, type PalSettingsPage } from './store.ts'
import { setChannelsState } from './channels/store.ts'

const capabilities = { memory: true, tasks: true, automations: false, own_skills: false, model: {} }
function pal(id: string, name: string, avatar: Pal['profile']['avatar'], patch: Partial<Pal> = {}, profile: Partial<Pal['profile']> = {}): Pal {
  return {
    id,
    version: 3,
    status: 'active',
    home_dir: `/Users/me/.koko/pals/${id}`,
    created_at: '2026-12-01T09:00:00Z',
    updated_at: '2026-12-18T09:00:00Z',
    canonical_thread_id: `thread-${id}`,
    thread_ids: [`thread-${id}`],
    ...patch,
    profile: { name, description: '', avatar, soul: '', user_context: '', system_prompt: '', capabilities, ...profile },
  }
}

const PALS: Pal[] = [
  pal('riri', 'Riri', { kind: 'emoji', emoji: '⭐' }, { built_in: true, pinned: true, created_at: '2026-11-01T09:00:00Z' }, {
    description: 'Your first Pal: fresh, helpful, bright and a bit cheeky.',
    soul: 'Fresh, bright and quick to help. A little cheeky, never at your expense, and plain about what she does not know.',
    user_context: 'Mobile engineer. Prefers concise answers. Works mostly in Kotlin and TypeScript.',
  }),
  pal('scout', 'Scout', { kind: 'preset', id: 'scout' }, { pinned: true, created_at: '2026-11-20T09:00:00Z', last_activity_at: '2026-12-19T08:00:00Z' }, { hue: 210 }),
  pal('rhea', 'Rhea', { kind: 'emoji', emoji: '🦉' }, { last_activity_at: '2026-12-19T07:30:00Z' }),
  pal('milo', 'Milo', { kind: 'emoji', emoji: '🐙' }, { last_activity_at: '2026-12-18T21:00:00Z', status: 'error', attention: { reason: 'auth', message: 'Sign in to Claude Code again', at: '2026-12-18T21:00:00Z' } }),
  pal('juno', 'Juno', { kind: 'preset', id: 'juno' }, { last_activity_at: '2026-12-17T10:00:00Z', status: 'paused' }, { hue: 30 }),
  pal('ivy', 'Ivy', { kind: 'emoji', emoji: '🌱' }, { last_activity_at: '2026-12-10T10:00:00Z' }),
  pal('hidden', 'Atlas', { kind: 'emoji', emoji: '🧭' }, { hidden: true }),
]
const PRESETS: PalPreset[] = [
  { id: 'coach', name: 'Coach', description: 'Keeps you moving on what matters', avatar: { kind: 'preset', id: 'coach' }, hue: 140, soul: 'Encouraging and practical.' },
]

setPalsState({ supported: true, pals: PALS, presets: PRESETS })
// Koko answers on Telegram; its Discord bot stopped on a missing intent.
setChannelsState({
  supported: true,
  channels: [
    {
      id: 'chan-telegram', pal_id: 'koko', provider: 'telegram', label: 'Koko on Telegram', enabled: true, status: 'connected', bot_name: '@koko_pal_bot',
      owner_user_ids: ['100200300'], audience: 'listed', allowed_user_ids: ['400500600'], allowed_chat_ids: ['-1001234567'], group_replies: 'mentioned',
      guest_access: 'ask_owner', guest_memory: false, guest_reply_limit: 5, secrets: { bot_token: 'set' }, created_at: '2026-12-18T09:00:00Z', updated_at: '2026-12-18T09:00:00Z',
    },
    {
      id: 'chan-discord', pal_id: 'koko', provider: 'discord', label: 'Koko on Discord', enabled: true, status: 'error',
      status_reason: 'Discord needs the Message Content intent. Turn it on under Privileged Gateway Intents on the Bot page.',
      owner_user_ids: ['123456789012345678'], guest_reply_limit: 5, secrets: { bot_token: 'set' }, created_at: '2026-12-18T09:00:00Z', updated_at: '2026-12-18T09:00:00Z',
    },
  ],
})
// Rhea waits on an approval; Scout has a reply you have not read.
setNav({ pending: { 'thread-rhea': { own: 'approval' } }, unread: { 'thread-scout': true } })
set({ selectedId: 'thread-riri' })

const mode = process.env.PALS_FIXTURE ?? 'both'
const page = (process.env.PALS_FIXTURE_PAGE || undefined) as PalSettingsPage | undefined

function Fixture() {
  const t = useTheme()
  return (
    <div testId="fixture-ready" style={{ display: 'flex', width: '100%', height: '100%', backgroundColor: t.surface }}>
      {mode !== 'drawer' && (
        <div testId="fixture-sidebar" style={{ display: 'flex', flexDirection: 'column', width: 280, flexShrink: 0, paddingTop: 12, backgroundColor: t.v('--sidebar'), borderRightWidth: 1, borderColor: t.border }}>
          <PalsSection />
        </div>
      )}
      {mode !== 'sidebar' && (
        <div testId="fixture-drawer" style={{ display: 'flex', flexDirection: 'column', width: 580, flexShrink: 0, backgroundColor: t.v('--popover'), borderLeftWidth: 1, borderColor: t.border }}>
          <PalSettingsView pal={PALS[0]!} page={page} />
        </div>
      )}
    </div>
  )
}

render(<ThemeProvider><Fixture /></ThemeProvider>, { title: 'Pals', width: mode === 'both' ? 980 : mode === 'drawer' ? 600 : 300, height: 760, focus: false })
process.stdin.on('end', () => process.exit(0))
process.stdin.on('close', () => process.exit(0))
