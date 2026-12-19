// A running thread's composer with side-question cards above it (`aside.verify.ts`): one answered while the agent
// keeps working, one still reading the transcript.
import '../native/local-build.ts'
import { render } from '@gpuix/react'
import { ComposerView } from '../Composer.tsx'
import { ThemeProvider, useTheme, Label } from '../ui.tsx'
import { onWindowKeyDown } from '../nav/keys.ts'
import { AsideStack } from './AsideStack.tsx'
import { askAside } from './store.ts'
import { set } from '../state.ts'

const THREAD = 'demo'
// No daemon here: the composer only sends (and so only asks) while connected.
set({ status: 'open' })
const never = () => new Promise<never>(() => {})
void askAside(THREAD, 'did it already touch the migration files?', async () => ({
  answer: 'Not yet. This turn it has read `crates/koko-store/src/schema.rs` and `migrations/0042_events.sql`, and it is now running `cargo nextest run -p koko-store`. No files have been edited so far.',
  through_seq: 412,
  running: true,
}))
void askAside(THREAD, "what's left after the tests pass?", never)

const rows = [
  ['You', 'Move thread events into their own table and keep the old reads working.'],
  ['Agent', 'Reading the store schema and the event projections first.'],
  ['Tool', 'Read crates/koko-store/src/schema.rs'],
  ['Tool', 'Read migrations/0042_events.sql'],
  ['Agent', 'The projection reads events by thread and sequence, so the new table needs that index. Running the store tests before changing anything.'],
  ['Tool', 'cargo nextest run -p koko-store · running'],
]

function Fixture() {
  const t = useTheme()
  return (
    <div style={{ width: '100%', height: '100%', display: 'flex', flexDirection: 'column', backgroundColor: t.surface, padding: 16 }}>
      <div style={{ display: 'flex', flexDirection: 'column', gap: 12, flexGrow: 1, minHeight: 0, paddingLeft: 8, paddingRight: 8 }}>
        {rows.map(([who, text], index) => (
          <div key={index} style={{ display: 'flex', flexDirection: 'column', gap: 2 }}>
            <Label color={t.textTertiary} size={11} weight={600}>{who}</Label>
            <Label color={who === 'Tool' ? t.textSecondary : t.text} size={who === 'Tool' ? 12 : 14}>{text}</Label>
          </div>
        ))}
      </div>
      <div style={{ display: 'flex', flexDirection: 'column', position: 'absolute', left: 16, right: 16, bottom: 16 }}>
        <ComposerView running canSteer onStop={() => {}} draftKey={THREAD} currentThreadId={THREAD} provider={{ kind: 'claude-code', instance: 'default' }} providers={[]} accounts={[]}
          mode="supervised" onModeChange={() => {}} catalogLoading={false} onReloadModels={async () => {}} onSend={async () => {}}
          onAside={(question) => void askAside(THREAD, question, never)}
          placeholder="Ask for follow-up changes"
          above={<AsideStack threadId={THREAD} ask={never} />} />
      </div>
    </div>
  )
}
render(<ThemeProvider><Fixture /></ThemeProvider>, { title: 'Side questions', width: Number(process.env.COMPOSER_WIDTH ?? 768), height: 720, focus: false, onKeyDown: onWindowKeyDown })
