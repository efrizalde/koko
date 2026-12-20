// Native fixture for Koko Pals (#248): the sidebar's Pals section beside a Pal's settings drawer, plus floating chat
// header, first-open empty hero, and Create Pal preset grid. `PALS_FIXTURE=sidebar|drawer|both|floating|floating-working|empty|create`
// (default both) picks what shows; `PALS_FIXTURE_PAGE` deep-links the drawer (memory, model, lifecycle…).
import '../native/local-build.ts'
import { render } from '@gpuix/react'
import type { Pal, PalPreset } from '../../../../packages/koko-client/src/types.ts'
import { set } from '../state.ts'
import { setNav } from '../nav/store.ts'
import { ink, Label, ThemeProvider, useTheme } from '../ui.tsx'
import { CreatePalForm } from './CreatePal.tsx'
import { PalEmptyHero, PalFloatingHeader } from './PalChatHero.tsx'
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
  pal('riri', 'Riri', { kind: 'preset', id: 'riri' }, { built_in: true, pinned: true, created_at: '2026-11-01T09:00:00Z' }, {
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
  { id: 'riri', name: 'Riri', description: 'Your first Pal: fresh, helpful, bright and a bit cheeky.', avatar: { kind: 'preset', id: 'riri' }, hue: 352, soul: 'Fresh, bright and quick to help.' },
  { id: 'reviewer', name: 'Reviewer', description: 'Reads changes closely and says what is wrong, what is risky and what is fine.', avatar: { kind: 'emoji', emoji: '🔎' }, hue: 210, soul: 'Careful code reviewer.' },
  { id: 'researcher', name: 'Researcher', description: 'Digs into a question across sources and comes back with a checked answer.', avatar: { kind: 'emoji', emoji: '📚' }, hue: 160, soul: 'Thorough researcher.' },
  { id: 'writer', name: 'Writing partner', description: 'Drafts, edits and tightens writing in your own voice.', avatar: { kind: 'emoji', emoji: '✍️' }, hue: 300, soul: 'Direct writing partner.' },
  { id: 'planner', name: 'Planner', description: 'Turns goals into plans, keeps track of what is due and checks in.', avatar: { kind: 'emoji', emoji: '🗓️' }, hue: 45, soul: 'Steady planner.' },
]

const mode = process.env.PALS_FIXTURE ?? 'both'
const page = (process.env.PALS_FIXTURE_PAGE || undefined) as PalSettingsPage | undefined

setPalsState({ supported: true, pals: PALS, presets: PRESETS })
setChannelsState({
  supported: true,
  channels: [
    {
      id: 'chan-telegram', pal_id: 'riri', provider: 'telegram', label: 'Riri on Telegram', enabled: true, status: 'connected', bot_name: '@riri_pal_bot',
      owner_user_ids: ['100200300'], audience: 'listed', allowed_user_ids: ['400500600'], allowed_chat_ids: ['-1001234567'], group_replies: 'mentioned',
      guest_access: 'ask_owner', guest_memory: false, guest_reply_limit: 5, secrets: { bot_token: 'set' }, created_at: '2026-12-18T09:00:00Z', updated_at: '2026-12-18T09:00:00Z',
    },
    {
      id: 'chan-discord', pal_id: 'riri', provider: 'discord', label: 'Riri on Discord', enabled: true, status: 'error',
      status_reason: 'Discord needs the Message Content intent. Turn it on under Privileged Gateway Intents on the Bot page.',
      owner_user_ids: ['123456789012345678'], guest_reply_limit: 5, secrets: { bot_token: 'set' }, created_at: '2026-12-18T09:00:00Z', updated_at: '2026-12-18T09:00:00Z',
    },
  ],
})
setNav({ pending: { 'thread-rhea': { own: 'approval' } }, unread: { 'thread-scout': true } })
set({
  selectedId: 'thread-riri',
  ...(mode === 'floating-working' ? { threads: [{ id: 'thread-riri', status: 'running' } as never] } : {}),
})

function Fixture() {
  const t = useTheme()
  if (mode === 'empty') {
    return (
      <div testId="fixture-ready" style={{ display: 'flex', width: '100%', height: '100%', backgroundColor: t.surface }}>
        <PalEmptyHero pal={PALS[0]!} />
      </div>
    )
  }
  if (mode === 'create') {
    return (
      <div testId="fixture-ready" style={{ display: 'flex', alignItems: 'center', justifyContent: 'center', width: '100%', height: '100%', backgroundColor: t.surface, padding: 24 }}>
        <div style={{ display: 'flex', flexDirection: 'column', width: 680, maxHeight: '100%', borderRadius: 16, borderWidth: 1, borderColor: t.border, backgroundColor: t.v('--popover'), overflow: 'hidden' }}>
          <CreatePalForm />
        </div>
      </div>
    )
  }
  if (mode === 'floating' || mode === 'floating-working') {
    return (
      <div testId="fixture-ready" style={{ position: 'relative', display: 'flex', flexDirection: 'column', width: '100%', height: '100%', backgroundColor: t.surface, paddingLeft: 80, paddingRight: 80 }}>
        <div style={{ display: 'flex', flexDirection: 'column', gap: 18, paddingTop: 124 }}>
          <div style={{ display: 'flex', justifyContent: 'flex-end' }}>
            <div style={{ paddingLeft: 14, paddingRight: 14, paddingTop: 9, paddingBottom: 9, borderRadius: 16, backgroundColor: ink(t, 0.07), maxWidth: 420 }}>
              <Label color={t.text} size={14} lineHeight={20}>Hey Riri — what is still open on our release plate today?</Label>
            </div>
          </div>
          <div style={{ display: 'flex', flexDirection: 'column', gap: 6, maxWidth: 560 }}>
            <Label color={t.text} size={14} lineHeight={21}>Two items left: verifying contrast across the new Pals screens and running the Windows smoke suite. Want me to check both?</Label>
          </div>
          <div style={{ display: 'flex', justifyContent: 'flex-end' }}>
            <div style={{ paddingLeft: 14, paddingRight: 14, paddingTop: 9, paddingBottom: 9, borderRadius: 16, backgroundColor: ink(t, 0.07), maxWidth: 420 }}>
              <Label color={t.text} size={14} lineHeight={20}>Yes, run both and flag anything blocking.</Label>
            </div>
          </div>
        </div>
        <PalFloatingHeader pal={PALS[0]!} />
      </div>
    )
  }
  return (
    <div testId="fixture-ready" style={{ display: 'flex', width: '100%', height: '100%', backgroundColor: t.surface }}>
      {mode !== 'drawer' && (
        <div testId="fixture-sidebar" style={{ display: 'flex', flexDirection: 'column', width: 264, flexShrink: 0, paddingTop: 12, backgroundColor: t.v('--sidebar'), borderRightWidth: 1, borderColor: t.border }}>
          <PalsSection />
        </div>
      )}
      {mode !== 'sidebar' && (
        <div testId="fixture-drawer" style={{ display: 'flex', flexDirection: 'column', width: 820, flexShrink: 0, backgroundColor: t.v('--popover'), borderLeftWidth: 1, borderColor: t.border }}>
          <PalSettingsView pal={PALS[0]!} page={page} />
        </div>
      )}
    </div>
  )
}

const width = mode === 'both' ? 1100 : mode === 'drawer' ? 840 : mode === 'sidebar' ? 280 : 920
render(<ThemeProvider><Fixture /></ThemeProvider>, { title: 'Pals', width, height: 760, focus: false })
process.stdin.on('end', () => process.exit(0))
process.stdin.on('close', () => process.exit(0))
