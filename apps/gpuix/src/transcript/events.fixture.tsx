// Standalone native verification of the wavy event lines between turns (`WavyLine.tsx`, `SessionMarkers.tsx`): no daemon
// connection, no production data.
//   EVENTS_MODE=rows        every event row on its own: session, model, permissions, branch, agent update, fork, rewind
//                           (opens into its ticket), pause, "Where you left off", and the delegated results ticket
//   EVENTS_MODE=transcript  the real transcript with markers, a pause and a rewind between turns, and the density setting
// Run through @gpuix/react/automation with GPUIX_BACKGROUND=1 (`events.verify.ts`).
import '../native/local-build.ts'
import { render } from '@gpuix/react'
import { emptyThreadState, type Block } from '../../../../packages/koko-client/src/transcript.ts'
import type { AgentResultItem, Thread } from '../../../../packages/koko-client/src/types.ts'
import { Button } from '../kit/Button.tsx'
import { onWindowKeyDown } from '../nav/keys.ts'
import { setWindowWidth } from '../shell/layout.ts'
import { set } from '../state.ts'
import { Transcript } from '../Transcript.tsx'
import { ThemeProvider, useTheme } from '../ui.tsx'
import { setEventDensity } from './eventLines.ts'
import { DelegatedResults } from './Messages.tsx'
import { EventNoticeRow } from './EventNotices.tsx'
import { AgentUpdatedRow, ContextChangedRow, ForkedRow, LeftOffRow, PauseRow, RewindRow, SessionClearedRow, SettingsChangedRow } from './SessionMarkers.tsx'

const mode = process.env.EVENTS_MODE ?? 'rows'
const day = (h: number, m = 0) => new Date(2026, 9, 25, h, m).toISOString()

type Of<K extends Block['kind']> = Extract<Block, { kind: K }>
const cleared: Of<'session_cleared'> = { kind: 'session_cleared', id: 'clear:5', turnId: 'turn1', at: day(9, 5), seq: 5 }
const settings: Of<'settings_changed'> = { kind: 'settings_changed', id: 'settings:6', turnId: 'turn1', at: day(9, 6), seq: 6, change: { provider: { kind: 'claude-code', instance: 'default' }, model: 'claude-opus-5-5', effort: 'high', previousModel: 'claude-sonnet-5-5', previousEffort: 'medium' } }
const context: Of<'context_changed'> = { kind: 'context_changed', id: 'context:7', turnId: 'turn1', at: day(9, 7), seq: 7, permissionMode: 'full-access', previousPermissionMode: 'supervised', branch: 'feat/login', previousBranch: 'main' }
const updated: Of<'agent_updated'> = { kind: 'agent_updated', id: 'agent-updated:8', turnId: 'turn1', at: day(9, 8), seq: 8, provider: 'codex' }
const forked = { kind: 'forked', id: 'fork:9', turnId: 'turn1', at: day(9, 9), seq: 9, sourceThreadId: 'source', sourceTurnId: 'turn1', sourceTitle: 'Expired login fallback', conversation: 'full', environment: 'shared' } as unknown as Of<'forked'>
const reverted: Of<'reverted'> = { kind: 'reverted', id: 'revert:40', turnId: 'turn2', at: day(14), seq: 40, commit: 'abc1234', filesRestored: false, conversation: 'forked' }
// A long harness-switch notice: the row must keep its label inside the column (ellipsized, never wider than the transcript).
const longSwitch = { kind: 'notice', id: 'notice:10', turnId: 'turn1', at: day(9, 10), seq: 10, level: 'info', text: 'Switched from Claude Code to Oh My Pi. Koko derived the handoff summary from the transcript (The previous harness wrote an empty handoff.). Conversation and workspace stay in this thread.', data: { kind: 'harness_switch', from: { kind: 'claude-code', instance: 'default' }, to: { kind: 'omp', instance: 'default' }, summary: 'Handoff summary', source: 'transcript', facts: null } } as unknown as Of<'notice'>
const results: AgentResultItem[] = [
  { task_id: 'task-1', thread_id: 'child-1', title: 'Audit the expired-login redirect', provider: 'codex', role: 'review', status: 'completed', result: 'No pre-launch path remains. `src/auth/session.ts` redirects to `/sign-in`.', workspace: 'shared' },
  { task_id: 'task-2', thread_id: 'child-2', title: 'Add a regression test', provider: 'claude-code', role: 'test', status: 'failed', error: 'The test runner was not installed.', workspace: 'worktree' },
]

const Rows = () => {
  const t = useTheme()
  return (
    <div testId="events-ready" style={{ display: 'flex', flexDirection: 'column', width: '100%', height: '100%', backgroundColor: t.surface, alignItems: 'center', padding: 24 }}>
      <div style={{ display: 'flex', flexDirection: 'column', width: 600, maxWidth: '100%' }}>
        <SessionClearedRow block={cleared} />
        <SettingsChangedRow block={settings} />
        <ContextChangedRow block={context} />
        <AgentUpdatedRow block={updated} />
        <ForkedRow block={forked} />
        <RewindRow block={reverted} count={2} removed={['Users with expired logins land on pre-launch sometimes.', 'Add a test for it.']} />
        <PauseRow label="4 hours later" at={day(13, 30)} />
        <LeftOffRow at={Date.parse(day(9))} />
        <EventNoticeRow block={longSwitch} threadId={'t1' as never} />
        <DelegatedResults items={results} at={day(15)} />
      </div>
    </div>
  )
}

const thread = { id: 'events', title: 'lumen-web', project_id: 'proj', provider: { kind: 'claude-code', instance: 'default' }, status: 'idle', permission_mode: 'full-access', created_at: day(9), updated_at: day(15) } as Thread
const turn = (n: number, at: string, user: string, answer: string): Block[] => [
  { kind: 'user', id: `u${n}`, turnId: `turn${n}`, at, seq: n * 10, message: { parts: [{ type: 'text', text: user }] } },
  { kind: 'assistant', id: `a${n}`, messageId: `a${n}`, segment: 0, turnId: `turn${n}`, at, seq: n * 10 + 1, origin: { kind: 'root' }, text: answer, thinking: '', complete: true },
  { kind: 'turn_end', id: `end${n}`, turnId: `turn${n}`, at, seq: n * 10 + 2, stopReason: 'completed', usage: { input_tokens: 0, output_tokens: 0, cache_read_tokens: 0, cache_write_tokens: 0 }, costUsd: null, durationMs: 62_000, terminalMessageId: `a${n}`, error: null },
]
const blocks: Block[] = [
  ...turn(1, day(9), 'Remove the pre-launch fallback from expired logins.', 'The fallback is gone (commit `def5678`). Expired sessions now go to the sign-in page.'),
  { ...settings, seq: 13 }, { ...context, seq: 14 }, { ...updated, seq: 15 },
  ...turn(2, day(13, 30), 'Users with expired logins land on pre-launch sometimes.', 'That path was removed in `def5678`; an expired session redirects to `/sign-in`.'),
  ...turn(3, day(13, 40), 'Add a test for it.', 'Added `session.test.ts` covering the redirect.'),
  { ...reverted, seq: 40 },
  ...turn(5, day(14, 5), 'Try a different approach: keep the fallback behind a flag.', 'Kept the fallback behind `PRELAUNCH_FALLBACK`, off by default.'),
]

function Chat() {
  const t = useTheme()
  return (
    <div testId="events-ready" style={{ display: 'flex', flexDirection: 'column', width: '100%', height: '100%', backgroundColor: t.surface }}>
      <div style={{ display: 'flex', gap: 8, padding: 12 }}>
        {(['all', 'important', 'none'] as const).map((value) => <Button key={value} testId={`density-${value}`} onClick={() => setEventDensity(value)}>{value}</Button>)}
      </div>
      <Transcript />
    </div>
  )
}

setWindowWidth(mode === 'rows' ? 760 : 1000)
if (mode !== 'rows') set({ status: 'open', threads: [thread], projects: [], selectedId: thread.id, open: { ...emptyThreadState(), loaded: true, thread, blocks } })
render(<ThemeProvider>{mode === 'rows' ? <Rows /> : <Chat />}</ThemeProvider>, { title: 'Event lines verification', width: mode === 'rows' ? 760 : 1000, height: mode === 'rows' ? 900 : 1100, focus: false, onKeyDown: onWindowKeyDown })
process.stdin.on('end', () => process.exit(0))
process.stdin.on('close', () => process.exit(0))
