// Standalone native fixture for compaction in the chat: no daemon connection, no production data. The transcript is built
// from daemon events through the shared projection (`applyEvent`), so it shows exactly what a live thread would.
//   COMPACTION_SCENE=settled  finished turns: a mid-turn auto-compaction, a background copy, an idle compaction, `/compact`
//   COMPACTION_SCENE=running  a live turn whose agent is compacting ("Compacting context…")
//   COMPACTION_SCENE=landed   the same live turn just after the compaction finished, before the agent carries on
// Run through @gpuix/react/automation with GPUIX_BACKGROUND=1 (`compaction.verify.ts`).
import '../native/local-build.ts'
import { render } from '@gpuix/react'
import { applyEvent, emptyThreadState, type ThreadState } from '../../../../packages/koko-client/src/transcript.ts'
import type { Project, Thread } from '../../../../packages/koko-client/src/types.ts'
import { onWindowKeyDown } from '../nav/keys.ts'
import { setWindowWidth } from '../shell/layout.ts'
import { set } from '../state.ts'
import { Transcript } from '../Transcript.tsx'
import { ThemeProvider, useTheme } from '../ui.tsx'

const scene = process.env.COMPACTION_SCENE ?? 'settled'
const USAGE = { input_tokens: 0, output_tokens: 0, cache_read_tokens: 0, cache_write_tokens: 0 }
const ago = (minutes: number, seconds = 0) => new Date(Date.now() - minutes * 60_000 + seconds * 1000).toISOString()

type Event = Record<string, unknown> & { kind: string }
const user = (text: string): Event => ({ kind: 'turn_started', message_id: `m-${text.length}-${text.slice(0, 6)}`, message: { parts: [{ type: 'text', text }] } })
const say = (id: string, text: string): Event => ({ kind: 'assistant_message_completed', message_id: id, text, thinking: '' })
const end = (ms: number, terminal: string | null): Event => ({ kind: 'turn_completed', stop_reason: 'completed', usage: USAGE, cost_usd: null, duration_ms: ms, terminal_message_id: terminal })
const notice = (text: string, data: unknown = null): Event => ({ kind: 'provider_notice', level: 'info', text, data })

/** Each turn: its id and its events, each at a time. */
function build(turns: [turnId: string, events: [at: string, event: Event][]][]): ThreadState {
  let state: ThreadState = { ...emptyThreadState(), loaded: true }
  let seq = 0
  for (const [turnId, events] of turns) for (const [at, event] of events) state = applyEvent(state, { seq: ++seq, turn_id: turnId, at, ...event } as never)
  return state
}

const midTurn: [string, Event][] = [
  [ago(52), user('Port the billing exporter to the new ledger API and keep the CSV columns identical.')],
  [ago(51), say('a1', 'Reading the exporter, its fixtures and the ledger client first.')],
  [ago(44), notice('compacting context')],
  [ago(44, 26), notice('Context compacted to 38000 tokens', { trigger: 'auto', pre_tokens: 312_000, post_tokens: 38_000 })],
  [ago(40), say('a2', 'Done. `exporter.ts` reads from `LedgerClient.entries()` now; the CSV header and column order are unchanged, and the 41 exporter tests pass against the recorded ledger fixtures.')],
  [ago(40), end(12 * 60_000, 'a2')],
]

const background: [string, Event][] = [
  [ago(30), user('Add the refund rows too.')],
  [ago(30), { kind: 'background_compaction_switched', provider: { kind: 'claude-code', instance: 'default' }, previous_session_id: 'source', session_id: 'copy', context_tokens_before: 180_000, context_tokens_after: 42_000, tail_turns: 1, cost_usd: 0.04 }],
  [ago(27), say('b1', 'Refunds are exported as negative amounts with `type = refund`, after the charge they reverse.')],
  [ago(27), end(3 * 60_000, 'b1')],
]

const idle: [string, Event][] = [
  [ago(14), { kind: 'idle_compaction_started', context_tokens: 241_000, cache_expires_at: ago(12), cache_ttl_seconds: 3600 }],
  [ago(13, 40), notice('Context compacted to 46000 tokens', { trigger: 'manual', pre_tokens: 241_000, post_tokens: 46_000 })],
  [ago(13, 40), end(20_000, null)],
]

const manual: [string, Event][] = [
  [ago(3), user('/compact')],
  [ago(3), notice('compacting context')],
  [ago(2, 41), notice('Context compacted to 21000 tokens', { trigger: 'manual', pre_tokens: 128_000, post_tokens: 21_000 })],
  [ago(2, 41), end(19_000, null)],
]

const live: [string, Event][] = [
  [ago(2), user('Now backfill last quarter with the new exporter and diff it against the old CSVs.')],
  [ago(2), say('l1', 'Running the backfill for July through September, one month at a time.')],
  [ago(0, -40), notice('Automatically compacting context')],
]

const thread = { id: 'thread', title: 'Billing exporter', project_id: 'proj', provider: { kind: 'claude-code', instance: 'default' }, status: scene === 'settled' ? 'idle' : 'running', permission_mode: 'supervised', created_at: ago(60), updated_at: ago(0) } as Thread
const project = { id: 'proj', name: 'ledger', path: '/tmp/ledger', is_git: true, brief_in_all_threads: false } as Project

const state = scene === 'settled'
  ? build([['t1', midTurn], ['t2', background], ['t3', idle], ['t4', manual]])
  : build([['t1', midTurn], ['t5', scene === 'landed' ? [...live, [ago(0, -12), notice('Context compacted to 52000 tokens', { trigger: 'auto', pre_tokens: 296_000, post_tokens: 52_000 })]] : live]])

function Chat() {
  const t = useTheme()
  return (
    <div testId="compaction-ready" style={{ display: 'flex', flexDirection: 'column', width: '100%', height: '100%', backgroundColor: t.surface }}>
      <Transcript />
    </div>
  )
}

setWindowWidth(1000)
set({ status: 'open', threads: [thread], projects: [project], selectedId: thread.id, open: { ...state, thread, providerUsage: { context: { used_tokens: 46_000, window_tokens: 1_000_000 } } as never } })
render(<ThemeProvider><Chat /></ThemeProvider>, { title: 'Compaction in the chat', width: 1000, height: 900, focus: false, onKeyDown: onWindowKeyDown })
process.stdin.on('end', () => process.exit(0))
process.stdin.on('close', () => process.exit(0))
