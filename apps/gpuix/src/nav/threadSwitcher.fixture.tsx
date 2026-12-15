// Evidence fixture for #553: four threads used in a known order, the switcher
// preview held open over a plain workspace. Driven by
// `scripts/thread-switcher-shots.ts`; no daemon, the state is seeded here.
import '../native/local-build.ts'
import { render } from '@gpuix/react'
import { set, type StateThread } from '../state.ts'
import { Label, ThemeProvider, useTheme } from '../ui.tsx'
import { onWindowKeyDown, onWindowKeyUp } from './keys.ts'
import { setNav } from './store.ts'
import { ThreadSwitcher } from './ThreadSwitcher.tsx'
import { handleSwitcherKeyDown, recordThreadUse } from './threadSwitcher.ts'

const thread = (id: string, title: string, status: StateThread['status'], project_id: string) =>
  ({ id, title, status, project_id, provider: { kind: 'codex', instance: 'default' } }) as unknown as StateThread

set({
  projects: [
    { id: 'koko', name: 'koko' },
    { id: 'notes', name: 'field-notes' },
  ] as never,
  threads: [
    thread('plan', 'Plan the release train', 'idle', 'koko'),
    thread('impl', 'Implement the switcher', 'running', 'koko'),
    thread('review', 'Review the open pull requests', 'awaiting-approval', 'koko'),
    thread('essay', 'Draft the launch essay', 'idle', 'notes'),
    thread('old', 'Archived experiment', 'archived', 'notes'),
  ],
  selectedId: 'impl',
  selectedMachineId: undefined,
})
setNav({ page: 'home', pending: { review: { own: 'question' } } })
for (const id of ['old', 'essay', 'review', 'plan', 'impl']) recordThreadUse({ id })
// Hold the chord and press again: the preview shows, highlighted past the
// previous thread, with the archived one already dropped.
const chord = process.platform === 'darwin' ? { cmd: true } : { ctrl: true }
const press = () => handleSwitcherKeyDown({ key: 'o', modifiers: { cmd: false, ctrl: false, alt: false, shift: false, ...chord } } as never)
press()
press()

function Fixture() {
  const t = useTheme()
  return (
    <div style={{ display: 'flex', width: '100%', height: '100%', backgroundColor: t.surface }}>
      <div style={{ width: 260, height: '100%', backgroundColor: t.v('--sidebar'), borderRightWidth: 1, borderColor: t.border, padding: 16 }}>
        <Label color={t.text} size={13} weight={600}>Recent threads</Label>
      </div>
      <div style={{ flexGrow: 1, padding: 24 }}>
        <Label color={t.text} size={16} weight={600}>Implement the switcher</Label>
        <Label color={t.textSecondary} size={13}>Hold the chord to preview, release to open.</Label>
      </div>
      <ThreadSwitcher />
    </div>
  )
}

render(<ThemeProvider><Fixture /></ThemeProvider>, {
  title: 'Recent thread switcher verification', width: 1100, height: 720, focus: false,
  onKeyDown: onWindowKeyDown, onKeyUp: onWindowKeyUp,
})
