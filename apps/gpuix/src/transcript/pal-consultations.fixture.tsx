// Standalone visual fixture for Tag Pals in regular threads:
//   - @ mention picker with Pals category
//   - Single-Pal completed response with expandable tool activity
//   - Concurrent multi-Pal responses (one streaming, one completed)
//   - Failed Pal response with Retry
//   - Thread header participant avatar stack + popover
import '../native/local-build.ts'
import { render } from '@gpuix/react'
import { emptyThreadState, threadPalParticipants, type Block, type PalConsultationBlock } from '../../../../packages/koko-client/src/transcript.ts'
import { FEATURE_THREAD_PAL_MENTIONS, type Pal, type Thread } from '../../../../packages/koko-client/src/types.ts'
import { palMentionPart } from '../../../../packages/koko-client/src/userInput.ts'
import { setPalsState } from '../pals/store.ts'
import { ThreadParticipantsPopover } from '../pals/ThreadParticipantsPopover.tsx'
import { PalAvatar } from '../pals/PalAvatar.tsx'
import { MentionChips } from '../composer/MentionChips.tsx'
import { onWindowKeyDown } from '../nav/keys.ts'
import { setWindowWidth } from '../shell/layout.ts'
import { set } from '../state.ts'
import { Label, ThemeProvider, useTheme } from '../ui.tsx'
import { PalConsultationRow } from './PalConsultationRow.tsx'
import { UserBubble } from './bubble.tsx'
import { muted } from './kit.tsx'

const now = new Date(2026, 9, 25, 14, 10).toISOString()

const palReviewer: Pal = {
  id: 'pal-reviewer',
  version: 1,
  status: 'active',
  built_in: false,
  pinned: true,
  hidden: false,
  created_at: now,
  updated_at: now,
  last_activity_at: now,
  thread_ids: [],
  consultation_thread_ids: [],
  profile: {
    name: 'Reviewer',
    description: 'Finds bugs, edge cases, and regressions',
    avatar: { kind: 'preset', id: 'reviewer' },
    hue: 210,
    soul: '',
    user_context: '',
    system_prompt: '',
    capabilities: { model: 'claude-sonnet-4-5', tools: [] },
  },
} as unknown as Pal

const palPlanner: Pal = {
  id: 'pal-planner',
  version: 1,
  status: 'active',
  built_in: false,
  pinned: false,
  hidden: false,
  created_at: now,
  updated_at: now,
  last_activity_at: now,
  thread_ids: [],
  consultation_thread_ids: [],
  profile: {
    name: 'Planner',
    description: 'Breaks large changes into calm steps',
    avatar: { kind: 'preset', id: 'planner' },
    hue: 145,
    soul: '',
    user_context: '',
    system_prompt: '',
    capabilities: { model: 'claude-sonnet-4-5', tools: [] },
  },
} as unknown as Pal

const palWriter: Pal = {
  id: 'pal-writer',
  version: 1,
  status: 'active',
  built_in: false,
  pinned: false,
  hidden: false,
  created_at: now,
  updated_at: now,
  last_activity_at: now,
  thread_ids: [],
  consultation_thread_ids: [],
  profile: {
    name: 'Writer',
    description: 'Tightens copy and documentation',
    avatar: { kind: 'preset', id: 'writer' },
    hue: 35,
    soul: '',
    user_context: '',
    system_prompt: '',
    capabilities: { model: 'claude-sonnet-4-5', tools: [] },
  },
} as unknown as Pal

const thread = {
  id: 'thread-pal-fixture',
  title: 'Refactor auth session checks',
  project_id: 'proj-1',
  provider: { kind: 'claude-code', instance: 'default' },
  model: 'claude-opus-4-5',
  status: 'idle',
  permission_mode: 'supervised',
  created_at: now,
  updated_at: now,
  features: [FEATURE_THREAD_PAL_MENTIONS],
} as unknown as Thread

const completedConsultation: PalConsultationBlock = {
  kind: 'pal_consultation',
  id: 'c-1',
  consultationId: 'c-1',
  sourceMessageId: 'u-1',
  turnId: 'u-1',
  at: now,
  seq: 2,
  palId: palReviewer.id,
  palName: 'Reviewer',
  palAvatar: palReviewer.profile.avatar,
  palHue: palReviewer.profile.hue,
  laneThreadId: 'lane-1',
  status: 'completed',
  text: 'The refresh guard looks solid. One edge case: if `expiresAt` is missing on a legacy token, `parseExpiry` returns `0` and forces an immediate sign-out.\n\nConsider treating a missing value as unknown instead of expired.',
  durationMs: 2400,
  tools: [
    { id: 't-1', name: 'Read', summary: 'src/auth/session.ts', completed: true, is_error: false },
    { id: 't-2', name: 'Search', summary: 'parseExpiry', completed: true, is_error: false },
  ],
}

const streamingConsultation: PalConsultationBlock = {
  kind: 'pal_consultation',
  id: 'c-2',
  consultationId: 'c-2',
  sourceMessageId: 'u-2',
  turnId: 'u-2',
  at: new Date(Date.now() - 24000).toISOString(),
  seq: 4,
  palId: palPlanner.id,
  palName: 'Planner',
  palAvatar: palPlanner.profile.avatar,
  palHue: palPlanner.profile.hue,
  laneThreadId: 'lane-2',
  status: 'running',
  text: '1. Keep legacy tokens valid during the migration window.\n2. Log a single structured warning when `expiresAt` is absent.',
  tools: [
    { id: 't-3', name: 'Search', summary: 'Checking session middleware callers', completed: false, is_error: false },
  ],
}

const failedConsultation: PalConsultationBlock = {
  kind: 'pal_consultation',
  id: 'c-3',
  consultationId: 'c-3',
  sourceMessageId: 'u-2',
  turnId: 'u-2',
  at: now,
  seq: 5,
  palId: palWriter.id,
  palName: 'Writer',
  palAvatar: palWriter.profile.avatar,
  palHue: palWriter.profile.hue,
  laneThreadId: 'lane-3',
  status: 'failed',
  text: '',
  error: 'This Pal has no model selected yet.',
  tools: [],
}

const blocks: Block[] = [completedConsultation, streamingConsultation, failedConsultation]
const participants = threadPalParticipants(blocks)

setPalsState({ supported: true, pals: [palReviewer, palPlanner, palWriter], presets: [] })
set({
  status: 'open',
  threads: [thread],
  projects: [],
  selectedId: thread.id,
  open: { ...emptyThreadState(), loaded: true, thread, blocks },
})

function PickerPreview() {
  const t = useTheme()
  const items = [palReviewer, palPlanner, palWriter]
  return (
    <div
      testId="pal-picker-preview"
      style={{
        display: 'flex',
        flexDirection: 'column',
        width: 440,
        borderRadius: 10.4,
        borderWidth: 1,
        borderColor: t.border,
        backgroundColor: t.popover,
        padding: 6,
        gap: 4,
      }}
    >
      <MentionChips
        chips={[
          { id: 'all', label: 'All' },
          { id: 'pal', label: 'Pals' },
          { id: 'thread', label: 'Threads' },
          { id: 'note', label: 'Notes' },
        ]}
        active="pal"
        onSelect={() => {}}
      />
      {items.map((pal, index) => (
        <div
          key={pal.id}
          style={{
            display: 'flex',
            alignItems: 'center',
            gap: 10,
            minHeight: 36,
            paddingLeft: 10,
            paddingRight: 10,
            borderRadius: 8,
            backgroundColor: index === 0 ? t.buttonSecondary : 'transparent',
          }}
        >
          <PalAvatar pal={pal} size={20} />
          <Label color={t.text} weight={500}>{pal.profile.name}</Label>
          <Label color={muted(t, 0.7)} truncate style={{ flexGrow: 1 }}>{pal.profile.description}</Label>
          <Label color={muted(t, 0.45)} size={12}>Pal</Label>
        </div>
      ))}
    </div>
  )
}

function Fixture() {
  const t = useTheme()
  return (
    <div
      testId="pal-consultations-fixture"
      style={{
        display: 'flex',
        flexDirection: 'column',
        width: '100%',
        height: '100%',
        backgroundColor: t.surface,
        padding: 24,
        gap: 20,
        overflowY: 'scroll',
      }}
    >
      <div style={{ display: 'flex', alignItems: 'center', justifyContent: 'space-between', maxWidth: 680, width: '100%', borderBottomWidth: 1, borderColor: t.border, paddingBottom: 12 }}>
        <Label color={t.text} size={15} weight={600}>{thread.title}</Label>
        <ThreadParticipantsPopover thread={thread} participants={participants} />
      </div>

      <PickerPreview />

      <div style={{ display: 'flex', flexDirection: 'column', maxWidth: 680, gap: 12 }}>
        <UserBubble
          parts={[
            palMentionPart({ id: palReviewer.id, name: palReviewer.profile.name }),
            { type: 'text', text: ' can you check the session expiry guard?' },
          ]}
          at={now}
          id="u-1"
          threadId={thread.id}
        />
        <PalConsultationRow block={completedConsultation} threadId={thread.id} />

        <UserBubble
          parts={[
            palMentionPart({ id: palPlanner.id, name: palPlanner.profile.name }),
            { type: 'text', text: ' ' },
            palMentionPart({ id: palWriter.id, name: palWriter.profile.name }),
            { type: 'text', text: ' plan the rollout and draft the note.' },
          ]}
          at={now}
          id="u-2"
          threadId={thread.id}
        />
        <PalConsultationRow block={streamingConsultation} threadId={thread.id} />
        <PalConsultationRow block={failedConsultation} threadId={thread.id} />
      </div>
    </div>
  )
}

setWindowWidth(760)
render(
  <ThemeProvider><Fixture /></ThemeProvider>,
  { title: 'Pal consultations fixture', width: 760, height: 880, focus: false, onKeyDown: onWindowKeyDown },
)
process.stdin.on('end', () => process.exit(0))
process.stdin.on('close', () => process.exit(0))
