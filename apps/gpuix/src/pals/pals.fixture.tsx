// Native fixture for Koko Pals (#248): sidebar grid + Pal Settings drawer (with close button), Create Pal 3x2 preset
// grid (all 5 bespoke portraits), Pal calm chat cards + desk strip, and Pal Detail right sidebar.
import '../native/local-build.ts'
import { render } from '@gpuix/react'
import type { Pal, PalGroup, PalGroupMessage, PalPreset, Settings, Thread } from '../../../../packages/koko-client/src/types.ts'
import type { TurnGroup } from '../../../../packages/koko-client/src/transcript.ts'
import { set } from '../state.ts'
import { setNav } from '../nav/store.ts'
import { ink, Label, ThemeProvider, useTheme } from '../ui.tsx'
import { CreatePalForm } from './CreatePal.tsx'
import { GroupChatPage } from './GroupChat.tsx'
import { setGroupsState } from './groups.ts'
import { PalEmptyHero, PalFloatingHeader } from './PalChatHero.tsx'
import { PalDeskStrip } from './PalDeskStrip.tsx'
import { PalDetailPane, type PalDetailTab } from './PalDetailPane.tsx'
import { HeartbeatCard } from './Heartbeat.tsx'
import { PalSettingsView } from './PalSettings.tsx'
import { PalsSection } from './PalsSection.tsx'
import { PalTurnActionCards } from './PalTurnCards.tsx'
import { PalMemoryReceipts } from './Receipts.tsx'
import { setPalsState, type PalSettingsPage } from './store.ts'
import { setChannelsState } from './channels/store.ts'
import { setSchedules } from '../schedules/store.ts'
import { setSettings } from '../settings/store.ts'

const capabilities = { memory: true, tasks: true, automations: false, own_skills: false, browser: true, model: { provider: { kind: 'claude-code' as const, instance: 'default' }, model: 'claude-sonnet-4-5', effort: 'high' } }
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
    soul: 'Warm, sharp, and quick to help without corporate filler. Keeps your release threads tidy and flags risks early.',
    user_context: 'Mobile engineer. Prefers concise answers.',
  }),
  pal('scout', 'Scout', { kind: 'preset', id: 'researcher' }, { pinned: true, created_at: '2026-11-20T09:00:00Z', last_activity_at: '2026-12-19T08:00:00Z' }, { hue: 160 }),
  pal('rhea', 'Rhea', { kind: 'preset', id: 'reviewer' }, { last_activity_at: '2026-12-19T07:30:00Z' }, { hue: 210 }),
  pal('milo', 'Milo', { kind: 'preset', id: 'writer' }, { last_activity_at: '2026-12-18T21:00:00Z', status: 'error', attention: { reason: 'auth', message: 'Sign in to Claude Code again', at: '2026-12-18T21:00:00Z' } }, { hue: 300 }),
  pal('juno', 'Juno', { kind: 'preset', id: 'planner' }, { last_activity_at: '2026-12-17T10:00:00Z', status: 'paused' }, { hue: 45 }),
  pal('ivy', 'Ivy', { kind: 'emoji', emoji: '🌱' }, { last_activity_at: '2026-12-10T10:00:00Z' }),
  pal('hidden', 'Atlas', { kind: 'emoji', emoji: '🧭' }, { hidden: true }),
]
const PRESETS: PalPreset[] = [
  { id: 'riri', name: 'Riri', description: 'Your first Pal: fresh, helpful, bright and a bit cheeky.', avatar: { kind: 'preset', id: 'riri' }, hue: 352, soul: '' },
  { id: 'reviewer', name: 'Reviewer', description: 'Reads changes closely and says what is wrong, what is risky and what is fine.', avatar: { kind: 'emoji', emoji: '🔎' }, hue: 210, soul: '' },
  { id: 'researcher', name: 'Researcher', description: 'Digs into a question across sources and comes back with a checked answer.', avatar: { kind: 'emoji', emoji: '📚' }, hue: 160, soul: '' },
  { id: 'writer', name: 'Writing partner', description: 'Drafts, edits and tightens writing in your own voice.', avatar: { kind: 'emoji', emoji: '✍️' }, hue: 300, soul: '' },
  { id: 'planner', name: 'Planner', description: 'Turns goals into plans, keeps track of what is due and checks in.', avatar: { kind: 'emoji', emoji: '🗓️' }, hue: 45, soul: '' },
]

const CHILD_THREADS: Thread[] = [
  {
    id: 'task-1',
    project_id: 'proj-koko',
    parent_thread_id: 'thread-riri',
    title: 'Run Windows Nightly smoke suite',
    provider: { kind: 'claude-code', instance: 'default' },
    status: 'running',
    permission_mode: 'supervised',
    pinned: false,
    created_at: '2026-12-20T08:00:00Z',
    updated_at: '2026-12-20T08:25:00Z',
  } as Thread,
  {
    id: 'task-2',
    project_id: 'proj-koko',
    parent_thread_id: 'thread-riri',
    title: 'Audit dark-mode contrast tokens',
    provider: { kind: 'codex', instance: 'default' },
    status: 'awaiting-approval',
    permission_mode: 'supervised',
    pinned: false,
    created_at: '2026-12-20T07:50:00Z',
    updated_at: '2026-12-20T08:20:00Z',
  } as Thread,
]

const SAMPLE_TURN: TurnGroup = {
  key: 'turn-1',
  turnId: 'turn-1',
  running: false,
  images: [],
  end: { id: 'end-1', kind: 'turn_end', seq: 10, at: '2026-12-20T08:26:00Z', durationMs: 4200, stopReason: 'end_turn' } as never,
  work: [
    {
      id: 'b-relay',
      kind: 'tool',
      seq: 2,
      at: '2026-12-20T08:25:01Z',
      origin: { kind: 'root' },
      complete: true,
      isError: false,
      call: {
        id: 'call-relay',
        name: 'koko_thread_send',
        input: { thread_id: 'thread-scout', message: 'Can you cross-check the Windows NSIS build flags for Nightly?' },
      },
      output: JSON.stringify({ reply: 'Checked — --no-webview2-bootstrapper is clean and all assets are copied.' }),
    },
    {
      id: 'b-delegate',
      kind: 'tool',
      seq: 3,
      at: '2026-12-20T08:25:05Z',
      origin: { kind: 'root' },
      complete: true,
      isError: false,
      call: {
        id: 'call-delegate',
        name: 'koko_agent_delegate',
        input: { title: 'Run Windows Nightly smoke suite', prompt: 'Execute the desktop smoke suite and report any regressions.' },
      },
      output: JSON.stringify({ thread_id: 'task-1' }),
    },
    {
      id: 'b-mem-1',
      kind: 'tool',
      seq: 4,
      at: '2026-12-20T08:25:10Z',
      origin: { kind: 'root' },
      complete: true,
      isError: false,
      call: {
        id: 'call-mem-1',
        name: 'koko_memory',
        input: { action: 'save', scope: { kind: 'pal', pal_id: 'riri' }, name: 'nightly-pref', title: 'Prefers concise release checklists' },
      },
      output: JSON.stringify({ ok: true, scope: { kind: 'pal', pal_id: 'riri' }, name: 'nightly-pref', title: 'Prefers concise release checklists' }),
    },
    {
      id: 'b-mem-2',
      kind: 'tool',
      seq: 5,
      at: '2026-12-20T08:25:11Z',
      origin: { kind: 'root' },
      complete: true,
      isError: false,
      call: { id: 'call-mem-2', name: 'koko_memory', input: { action: 'search', query: 'release' } },
      output: JSON.stringify({ entries: [] }),
    },
  ],
} as unknown as TurnGroup

const mode = process.env.PALS_FIXTURE ?? 'both'
const page = (process.env.PALS_FIXTURE_PAGE || undefined) as PalSettingsPage | undefined

if (page === 'heartbeat' || process.env.PALS_FIXTURE_PAGE === 'heartbeat-chat') PALS[0]!.heartbeat = {
  enabled: true, interval_minutes: 60, quiet_start: 0, quiet_end: 8, revision: 1, next_at: null, message: process.env.PALS_FIXTURE_PAGE === 'heartbeat-chat' ? {
    id: '1', thread_id: 'thread-riri', at: '2026-12-20T08:30:00Z', reason: 'A saved idea was due',
    text: 'You mentioned a release checklist. Want me to draft one that includes the Nightly flags and a Windows smoke test?',
  } : null,
  intentions: [{ id: 'idea', text: 'Revisit the release checklist', due: '', expires: '' }],
  history: [{ at: '2026-12-26T08:00:00Z', outcome: 'No new context', tokens: 0 }], month_tokens: 2654, preview: 'Revisit an idea',
}

const SAMPLE_GROUP: PalGroup = {
  id: 'group-release',
  name: 'Release crew',
  members: [
    { pal_id: 'riri', status: 'active' },
    { pal_id: 'rhea', status: 'active' },
    { pal_id: 'milo', status: 'active' },
  ],
  reply_mode: 'all',
  speaking_mode: 'auto',
  created_at: '2026-12-18T09:00:00Z',
  updated_at: '2026-12-20T09:00:00Z',
}

const SAMPLE_GROUP_MESSAGES: PalGroupMessage[] = [
  { id: 'gm-1', group_id: 'group-release', seq: 1, kind: 'message', author: { kind: 'user' }, text: 'Team, let us review the Nightly release notes and polish before shipping!', created_at: '2026-12-20T09:01:00Z' },
  { id: 'gm-2', group_id: 'group-release', seq: 2, kind: 'message', author: { kind: 'pal', pal_id: 'riri' }, text: 'Already on it! The Windows Nightly build is green and all 5 Pal portraits are bundled cleanly.', created_at: '2026-12-20T09:01:12Z' },
  { id: 'gm-3', group_id: 'group-release', seq: 3, kind: 'message', author: { kind: 'pal', pal_id: 'rhea' }, text: 'I checked the diff — zero TypeScript warnings and all 26 Pals tests pass. Only note: double-check the group composer Enter shortcut.', created_at: '2026-12-20T09:01:24Z' },
  { id: 'gm-4', group_id: 'group-release', seq: 4, kind: 'message', author: { kind: 'pal', pal_id: 'milo' }, text: 'Tightened the changelog copy down to 4 crisp bullets so it reads in ten seconds.', created_at: '2026-12-20T09:01:36Z' },
]

const tagged = process.env.PALS_FIXTURE_PAGE === 'tagged'
setPalsState({
  supported: true, pals: PALS, presets: PRESETS,
  consultations: tagged ? [
    { pal_id: 'riri', thread_id: 'access', title: 'Review Care access', source_message_id: 'msg1', source_seq: 1, consultation_id: 'tag1', queued: false, tool: { id: 'grep1', name: 'grep', summary: 'Care roles' } },
    { pal_id: 'riri', thread_id: 'notes', title: 'Release notes', source_message_id: 'msg2', source_seq: 2, consultation_id: 'tag2', queued: false },
  ] : [],
})
setSettings({ browser_use: { enabled: true, allowed_sites: ['docs.rs'], blocked_sites: [] } } as unknown as Settings)
setGroupsState({
  supported: true,
  groups: [SAMPLE_GROUP],
  timelines: { 'group-release': { messages: SAMPLE_GROUP_MESSAGES, hasMore: false, loading: false } },
})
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
      status_reason: 'Discord needs the Message Content intent.',
      owner_user_ids: ['123456789012345678'], guest_reply_limit: 5, secrets: { bot_token: 'set' }, created_at: '2026-12-18T09:00:00Z', updated_at: '2026-12-18T09:00:00Z',
    },
  ],
})
setNav({ pending: { 'thread-rhea': { own: 'approval' } }, unread: { 'thread-scout': true } })
setSchedules({
  loaded: true,
  schedules: {
    'sched-1': {
      id: 'sched-1',
      holder: '',
      name: 'Koko release watch',
      prompt: 'Check open release MRs and summarize blockers.',
      enabled: true,
      timing: { kind: 'every_hours', hours: 6 },
      next_run_at: '2026-12-20T20:53:00Z',
      created_at: '2026-12-18T09:00:00Z',
      thread_id: 'thread-riri',
      thread_policy: 'continue',
    } as never,
    'sched-2': {
      id: 'sched-2',
      holder: '',
      name: 'Dec 24 release checklist',
      prompt: 'Remind me about release checklist items.',
      enabled: true,
      timing: { kind: 'once', at: '2026-12-24T10:30:00Z' },
      next_run_at: '2026-12-24T10:30:00Z',
      created_at: '2026-12-17T09:00:00Z',
      thread_id: 'thread-riri',
      thread_policy: 'continue',
    } as never,
    'sched-3': {
      id: 'sched-3',
      holder: '',
      name: 'Nightly QA smoke digest',
      prompt: 'Summarize nightly smoke test runs.',
      enabled: false,
      timing: { kind: 'daily', time: '09:00' },
      created_at: '2026-12-16T09:00:00Z',
      thread_id: 'thread-riri',
      thread_policy: 'continue',
    } as never,
  },
})
set({
  status: 'open',
  selectedId: 'thread-riri',
  threads: [
    ...(mode === 'floating-working' ? [{ id: 'thread-riri', status: 'running' } as never] : []),
    ...(tagged ? [] : CHILD_THREADS),
    {
      id: 'task-3',
      project_id: 'proj-koko',
      parent_thread_id: 'thread-riri',
      title: 'Summarize MR 3107 thread',
      provider: { kind: 'claude-code', instance: 'default' },
      status: 'idle',
      permission_mode: 'supervised',
      pinned: false,
      created_at: '2026-12-20T16:40:00Z',
      updated_at: '2026-12-20T17:17:00Z',
    } as Thread,
  ],
  open: {
    thread: null,
    loaded: true,
    loading: false,
    loadingEarlier: false,
    nextBeforeSeq: null,
    error: null,
    blocks: [
      {
        kind: 'approval',
        id: 'app-hist-1',
        turnId: 'turn-1',
        at: '2026-12-20T13:30:00Z',
        seq: 12,
        approval: {
          id: 'app-hist-1',
          thread_id: 'thread-riri',
          turn_id: 'turn-1',
          tool_name: 'web_fetch',
          input: {},
          summary: 'Fetch release assets from github.com/efrizalde/koko to verify the 0.3.8 installer manifest.',
          suggestions: [],
          created_at: '2026-12-20T13:30:00Z',
        },
        decision: { decision: 'allow_once' },
      },
      {
        kind: 'approval',
        id: 'app-hist-2',
        turnId: 'turn-0',
        at: '2026-12-19T18:00:00Z',
        seq: 8,
        approval: {
          id: 'app-hist-2',
          thread_id: 'thread-riri',
          turn_id: 'turn-0',
          tool_name: 'koko_computer_act',
          input: { app: 'Figma' },
          summary: 'Inspect the Koko Pals color tokens in Figma.',
          suggestions: [],
          created_at: '2026-12-19T18:00:00Z',
        },
        decision: { decision: 'allow_always' },
      },
    ],
    pendingApprovals: [],
    pendingQuestions: [],
    pins: process.env.PALS_FIXTURE_PINS === '0' ? [] : [
      { message_id: 'pin-1', turn_id: 'turn-1', seq: 1, role: 'assistant', preview: 'Release order: merge the ready pull requests, then bump the version once.', pinned_at: '2026-12-02T09:00:00Z' },
      { message_id: 'pin-2', turn_id: 'turn-2', seq: 2, role: 'user', preview: 'Never publish on a Friday.', pinned_at: '2026-12-09T09:00:00Z' },
      { message_id: 'pin-3', turn_id: 'turn-3', seq: 3, role: 'assistant', preview: 'The old smoke checklist, before we split Windows out.', pinned_at: '2026-12-12T09:00:00Z', reverted: true },
      { message_id: 'pin-4', turn_id: 'turn-4', seq: 4, role: 'assistant', preview: 'Signing certificate renews on 14 March. I will remind you two weeks before, and again on the day if it is still open.', pinned_at: '2026-12-18T09:00:00Z' },
      { message_id: 'pin-5', turn_id: 'turn-5', seq: 5, role: 'user', preview: 'Keep answers short when I am on my phone.', pinned_at: '2026-12-20T09:00:00Z' },
    ],
    diffs: {},
    usage: null,
    lastSeq: 12,
  } as never,
})

const ririUnset: Pal = { ...PALS[0]!, profile: { ...PALS[0]!.profile, capabilities: { ...capabilities, model: {} } } }
const ririThread = { id: 'thread-riri', title: 'Riri', provider: { kind: 'claude-code', instance: 'default' }, status: 'idle' } as Thread

function Fixture() {
  const t = useTheme()
  if (mode === 'empty') {
    return (
      <div testId="fixture-ready" style={{ display: 'flex', width: '100%', height: '100%', backgroundColor: t.surface }}>
        <PalEmptyHero pal={ririUnset} />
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
  if (mode === 'group-chat') {
    return (
      <div testId="fixture-ready" style={{ display: 'flex', width: '100%', height: '100%', backgroundColor: t.surface }}>
        <GroupChatPage group={SAMPLE_GROUP} />
      </div>
    )
  }
  if (mode === 'pal-detail') {
    return (
      <div testId="fixture-ready" style={{ display: 'flex', width: '100%', height: '100%', backgroundColor: t.surface, justifyContent: 'flex-end' }}>
        <div style={{ display: 'flex', flexDirection: 'column', width: 340, height: '100%', borderLeftWidth: 1, borderColor: t.border, backgroundColor: t.content }}>
          <PalDetailPane pal={PALS[0]!} thread={ririThread} width={340} />
        </div>
      </div>
    )
  }
  if (mode === 'pal-detail-tabs') {
    const tabs: PalDetailTab[] = ['activity', 'approvals', 'identity', 'computer']
    return (
      <div testId="fixture-ready" style={{ display: 'flex', width: '100%', height: '100%', backgroundColor: t.surface }}>
        {tabs.map((initialTab) => (
          <div key={initialTab} style={{ display: 'flex', flexDirection: 'column', width: 330, height: '100%', borderRightWidth: 1, borderColor: t.border, backgroundColor: t.content }}>
            <PalDetailPane pal={PALS[0]!} thread={ririThread} width={330} initialTab={initialTab} />
          </div>
        ))}
      </div>
    )
  }
  if (mode === 'pal-chat') {
    if (process.env.PALS_FIXTURE_PAGE === 'heartbeat-chat') {
      return (
        <div testId="fixture-ready" style={{ position: 'relative', display: 'flex', flexDirection: 'column', width: '100%', height: '100%', backgroundColor: t.surface, paddingLeft: 80, paddingRight: 80, overflow: 'hidden' }}>
          <div style={{ display: 'flex', flexDirection: 'column', gap: 14, paddingTop: 112, paddingBottom: 96, flexGrow: 1 }}>
            <div style={{ display: 'flex', justifyContent: 'flex-end' }}>
              <div style={{ paddingLeft: 14, paddingRight: 14, paddingTop: 9, paddingBottom: 9, borderRadius: 16, backgroundColor: ink(t, 0.07), maxWidth: 440 }}>
                <Label color={t.text} size={14} lineHeight={20}>Hey Riri, ask Scout about the Nightly flags and kick off the smoke suite.</Label>
              </div>
            </div>
            <PalTurnActionCards pal={PALS[0]!} group={SAMPLE_TURN} threadId="thread-riri" />
            <div style={{ display: 'flex', flexDirection: 'column', gap: 4, maxWidth: 620 }}>
              <Label color={t.text} size={14} lineHeight={22.75}>Done! Scout confirmed the Nightly packaging flags are clean, and I kicked off the Windows smoke suite in the background. I will ping you as soon as it finishes.</Label>
              <PalMemoryReceipts group={SAMPLE_TURN} threadId="thread-riri" />
            </div>
            <div style={{ display: 'flex', flexDirection: 'column', gap: 4, maxWidth: 620 }}>
              <Label color={t.text} size={14} lineHeight={22.75}>
                All three were idle, so they will read the notes on their next turn with no replies owed unless they choose to. Also noted: only Riri has heartbeat enabled (hourly, quiet 01 to 08, last runs "Nothing to revisit") and 3 disabled chat-app channels (Telegram, Slack, Discord).
              </Label>
              <Label color={t.textTertiary} size={12} lineHeight={16}>3:06 PM</Label>
            </div>
            <HeartbeatCard pal={PALS[0]!} threadId="thread-riri" />
          </div>
          <div style={{ position: 'absolute', left: 80, right: 80, bottom: 0, display: 'flex', flexDirection: 'column', paddingBottom: 16 }}>
            <div
              style={{
                display: 'flex',
                alignItems: 'center',
                gap: 10,
                height: 46,
                paddingLeft: 14,
                paddingRight: 8,
                borderRadius: 14,
                borderWidth: 1,
                borderColor: t.border,
                backgroundColor: t.surface,
              }}
            >
              <Label color={t.textSecondary} size={18} lineHeight={20}>+</Label>
              <Label color={t.textSecondary} size={14} lineHeight={20} style={{ flexGrow: 1 }}>Message Riri…</Label>
              <div style={{ width: 30, height: 30, borderRadius: 15, backgroundColor: ink(t, 0.08), display: 'flex', alignItems: 'center', justifyContent: 'center' }}>
                <Label color={t.textSecondary} size={14} lineHeight={16}>↑</Label>
              </div>
            </div>
          </div>
          <PalFloatingHeader pal={PALS[0]!} />
        </div>
      )
    }
    return (
      <div testId="fixture-ready" style={{ position: 'relative', display: 'flex', flexDirection: 'column', width: '100%', height: '100%', backgroundColor: t.surface, paddingLeft: 80, paddingRight: 80 }}>
        <div style={{ display: 'flex', flexDirection: 'column', gap: 14, paddingTop: 120, flexGrow: 1 }}>
          <div style={{ display: 'flex', justifyContent: 'flex-end' }}>
            <div style={{ paddingLeft: 14, paddingRight: 14, paddingTop: 9, paddingBottom: 9, borderRadius: 16, backgroundColor: ink(t, 0.07), maxWidth: 440 }}>
              <Label color={t.text} size={14} lineHeight={20}>Hey Riri, ask Scout about the Nightly flags and kick off the smoke suite.</Label>
            </div>
          </div>
          <PalTurnActionCards pal={PALS[0]!} group={SAMPLE_TURN} threadId="thread-riri" />
          <div style={{ display: 'flex', flexDirection: 'column', gap: 4, maxWidth: 560 }}>
            <Label color={t.text} size={14} lineHeight={21}>Done! Scout confirmed the Nightly packaging flags are clean, and I kicked off the Windows smoke suite in the background. I will ping you as soon as it finishes.</Label>
            <PalMemoryReceipts group={SAMPLE_TURN} threadId="thread-riri" />
          </div>
        </div>
        <div style={{ paddingBottom: 16 }}>
          <HeartbeatCard pal={PALS[0]!} threadId="thread-riri" />
          <PalDeskStrip pal={PALS[0]!} />
        </div>
        <PalFloatingHeader pal={PALS[0]!} />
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
        <div testId="fixture-drawer" style={{ display: 'flex', flexDirection: 'column', width: 840, flexShrink: 0, backgroundColor: t.v('--popover'), borderLeftWidth: 1, borderColor: t.border }}>
          <PalSettingsView pal={PALS[0]!} page={page} onClose={() => {}} />
        </div>
      )}
    </div>
  )
}

const width = mode === 'pal-detail-tabs' ? 1320 : mode === 'both' ? 1120 : mode === 'drawer' ? 860 : mode === 'sidebar' ? 280 : mode === 'pal-detail' ? 420 : 920
render(<ThemeProvider><Fixture /></ThemeProvider>, { title: 'Pals', width, height: Number(process.env.PALS_FIXTURE_HEIGHT) || 760, focus: false })
process.stdin.on('end', () => process.exit(0))
process.stdin.on('close', () => process.exit(0))
