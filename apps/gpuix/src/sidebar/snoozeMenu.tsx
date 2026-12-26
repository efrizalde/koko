// The Snooze menu items shared by the sidebar row menu and the title bar
// menu (#47): presets, Custom… (the snooze dialog), and Wake / Change time
// while snoozed. Every choice goes through `nav/actions.ts`, so Undo and
// advance-to-next behave the same from every entry point.
import { isSnoozed, SNOOZE_PRESETS, snoozePresetLabel, wakeLabel } from '../../../../packages/koko-client/src/snooze.ts'
import type { Thread } from '../../../../packages/koko-client/src/types.ts'
import { showDialog } from '../dialogs/store.ts'
import { chordCaps, useCommandChord } from '../nav/keybindings.ts'
import { getState } from '../state.ts'
import { snoozeThread, wakeThread } from '../nav/actions.ts'
import { N } from '../nav/glyphs.ts'
import { MenuItem, MenuLabel, MenuSeparator } from '../nav/overlay.tsx'
import { toastProblem } from '../problems/toast.ts'

export function SnoozeMenuItems({ thread }: { thread: Thread }) {
  const snoozed = isSnoozed(thread)
  // The chord acts on the open thread only, so its hint shows only there,
  // and reads the binding in force instead of naming the shipped chord.
  const snoozeChord = useCommandChord('snooze-thread')
  const snoozeHint = snoozeChord && getState().selectedId === thread.id ? chordCaps(snoozeChord).join('') : undefined
  const fail = (action: string) => (e: unknown) => toastProblem(e, { action, projectId: thread.project_id })
  return (
    <>
      {snoozed && (
        <>
          <MenuLabel>{`Snoozed ${wakeLabel(thread)}`}</MenuLabel>
          <MenuItem id="wake" testId="thread-menu-wake" icon={N.wake} motion="wake" label="Wake" onSelect={() => void wakeThread(thread).catch(fail('wake the thread'))} />
        </>
      )}
      <MenuLabel>{snoozed ? 'Change time' : 'Snooze'}</MenuLabel>
      {SNOOZE_PRESETS.map((preset) => (
        <MenuItem
          key={preset.id}
          id={`snooze-${preset.id}`}
          testId={`thread-menu-snooze-${preset.id}`}
          icon={N.moon}
          motion="snooze"
          label={snoozePresetLabel(preset)}
          onSelect={() => void snoozeThread(thread, preset.choice(new Date())).catch(fail('snooze the thread'))}
        />
      ))}
      <MenuItem id="snooze-custom" testId="thread-menu-snooze-custom" icon={N.snoozeCustom} motion="snoozeCustom" label="Custom…" shortcut={snoozeHint} onSelect={() => showDialog({ kind: 'snooze', threadId: thread.id })} />
      <MenuSeparator />
    </>
  )
}
