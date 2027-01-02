import { Tip } from '../nav/overlay.tsx'
import { IconButton } from '../kit/IconButton.tsx'
import { Kbd } from '../kit/Kbd.tsx'
import { Label, useTheme } from '../ui.tsx'
import { PickerMenu, PickerLabel } from './Menu.tsx'
import { chordCaps, useCommandChord } from '../nav/keybindings.ts'

const keyboard = '<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 22 22" width="22" height="22" stroke="currentColor" fill="none" stroke-width="1.5" stroke-linecap="round"><rect x="1" y="4" width="20" height="14" rx="2"/><path d="M5 8h.3m3.7 0h.3m3.7 0h.3m3.7 0h.3M5 11h.3m3.7 0h.3m3.7 0h.3m3.7 0h.3M7 14h8"/></svg>'

export function ComposerShortcuts({ running, steer, canSteer, launch }: { running: boolean; steer: boolean; canSteer: boolean; launch: boolean }) {
  const t = useTheme()
  const stashChord = useCommandChord('stash-draft')
  const editQueuedChord = useCommandChord('edit-newest-queued')
  const sendOldestChord = useCommandChord('send-oldest-queued')
  const steerChord = useCommandChord('steer-or-send-and-advance')
  const rows: [string, string[]][] = [
    [running ? steer ? 'Steer now' : 'Queue follow-up' : 'Send', ['↵']],
  ]
  if ((!running || canSteer) && steerChord) rows.push([running ? 'Steer now' : launch ? 'Start in background' : 'Send and open next', chordCaps(steerChord)])
  rows.push(['New line', ['⇧', '↵']])
  if (running) rows.push(['Stop when menus are closed', ['Esc']])
  rows.push(['Paste inline', ['⌘', '⇧', 'V']])
  if (stashChord) rows.push(['Stash prompt', chordCaps(stashChord)])
  if (!launch) {
    if (editQueuedChord) rows.push(['Edit last queued message', chordCaps(editQueuedChord)])
    if (canSteer && sendOldestChord) rows.push(['Send oldest queued now', chordCaps(sendOldestChord)])
    rows.push(['Move focused queued message', ['⌥', '↑', '↓']], ['Recall prompt', ['↑', '↓']])
  }
  rows.push(['Select suggestion', ['Tab', '↵']])
  return <PickerMenu testId="composer-shortcuts" label="Keyboard shortcuts" side="top" align="start" width={348} padding={10}
    trigger={open => <Tip label="Keyboard shortcuts · Enter" size={28}><IconButton label="Keyboard shortcuts" icon={keyboard} motion="keyboardShortcuts" active={open} /></Tip>}>
    <PickerLabel>{running ? 'While running' : launch ? 'New chat' : 'In this thread'}</PickerLabel>
    {rows.map(([name, keys]) => <div key={keys.join('')} style={{ display: 'flex', flexShrink: 0, alignItems: 'center', justifyContent: 'space-between', gap: 8, height: 28, paddingLeft: 6, paddingRight: 6 }}>
      <Label color={t.text} size={13} truncate>{name}</Label>
      <Kbd keys={keys} />
    </div>)}
  </PickerMenu>
}
