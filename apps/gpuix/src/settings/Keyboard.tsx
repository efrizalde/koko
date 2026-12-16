// Settings › Keyboard (#35): every bindable command with its chord and
// context, unassigned commands included, plus a recorder. Recording
// validates the chord (a modifier is required except for function keys),
// warns about layout typing and built-in collisions, and names a conflicting
// command before a one-click replace moves the binding. Rows unassign and
// reset individually; the section resets all. Bindings persist through
// `nav/keybindings.ts` and take effect at once. The built-in list below is
// the reference sheet: a custom binding shadows a built-in chord while its
// command's surface is showing, and yields everywhere else.
import { useEffect, useState } from 'react'
import { Button } from '../kit/Button.tsx'
import { Kbd } from '../kit/Kbd.tsx'
import { SearchField } from '../kit/SearchField.tsx'
import {
  BINDABLE_COMMANDS, BUILTIN_CHORDS, builtinCollision, chordCaps, chordFromEvent,
  commandChord, conflictingCommand, formatChord, isCustomized, moveBinding,
  parseChord, resetAllBindings, resetCommandBinding, searchCommands,
  setCommandBinding, useKeybindings, validateChord, type Chord,
} from '../nav/keybindings.ts'
import { addWindowKeyHandler } from '../nav/keys.ts'
import { shortcutLabel } from '../platform/keys.ts'
import { Label, useTheme } from '../ui.tsx'
import { Row, Section } from './controls.tsx'

const chordLabel = (chord: Chord) => shortcutLabel(chordCaps(chord).join(''))

interface Pending {
  id: string
  chord: Chord
  message: string
  /** The conflicting command a replace would unassign, when there is one. */
  replaceId?: string
}

export function Keyboard() {
  const t = useTheme()
  useKeybindings()
  const [query, setQuery] = useState('')
  const [recording, setRecording] = useState<string | null>(null)
  const [error, setError] = useState<string | null>(null)
  const [pending, setPending] = useState<Pending | null>(null)

  const stop = () => { setRecording(null); setError(null) }
  const start = (id: string) => { setPending(null); setError(null); setRecording(id) }

  useEffect(() => {
    if (!recording) return
    return addWindowKeyHandler((event) => {
      const key = (event.key ?? '').toLowerCase()
      if (key === 'escape') { stop(); return true }
      if (key === 'backspace' || key === 'delete') { setCommandBinding(recording, null); stop(); return true }
      const chord = chordFromEvent(event)
      if (!chord) return true // a modifier alone, or the other command key: keep waiting
      const verdict = validateChord(chord)
      if (!verdict.ok) { setError(verdict.error ?? 'That chord cannot be used.'); return true }
      const conflict = conflictingCommand(recording, chord)
      const builtin = builtinCollision(chord)
      stop()
      if (conflict) {
        setPending({ id: recording, chord, replaceId: conflict.id, message: `${chordLabel(chord)} already runs “${conflict.label}”. Replace it and leave that command unassigned?` })
      } else if (builtin) {
        setPending({ id: recording, chord, message: `${chordLabel(chord)} is the built-in shortcut for “${builtin}”. Your binding wins while this command's surface is showing and yields everywhere else.` })
      } else if (verdict.warning) {
        setPending({ id: recording, chord, message: verdict.warning })
      } else {
        setCommandBinding(recording, formatChord(chord))
      }
      return true
    })
  }, [recording])

  const commands = searchCommands(query)
  const needle = query.trim().toLowerCase()
  const builtins = BUILTIN_CHORDS.filter((builtin) => !needle
    || builtin.label.toLowerCase().includes(needle) || builtin.chord.includes(needle))
  const anyCustom = BINDABLE_COMMANDS.some((command) => isCustomized(command.id))

  return <>
    <Section
      id="keyboard-shortcuts"
      title="Shortcuts"
      accessory={<Button testId="keyboard-reset-all" variant="ghost" size="sm" disabled={!anyCustom} onClick={() => { setPending(null); stop(); resetAllBindings() }}>Reset all</Button>}
    >
      <Row title="" description="Select Record, then press a chord. Escape cancels; Backspace unassigns. A modifier is required except for function keys.">
        <SearchField testId="keyboard-search" label="Search shortcuts" placeholder="Search shortcuts…" value={query} onChange={setQuery} width={220} />
      </Row>
      {commands.map((command) => {
        const chord = commandChord(command.id)
        const isRecording = recording === command.id
        const rowPending = pending?.id === command.id ? pending : null
        const status = isRecording
          ? error ?? 'Press a shortcut…'
          : rowPending ? rowPending.message
          : `${command.context}${isCustomized(command.id) ? ' · Custom' : chord ? ' · Default' : ''}`
        return <Row
          key={command.id}
          testId={`keyboard-row-${command.id}`}
          title={command.label}
          description={status}
        >
          {chord
            ? <Kbd keys={chordCaps(chord)} testId={`keyboard-chord-${command.id}`} />
            : <Button testId={`keyboard-unassigned-${command.id}`} variant="ghost" size="sm" onClick={() => start(command.id)}>Unassigned</Button>}
          {rowPending
            ? <>
                <Button testId={`keyboard-confirm-${command.id}`} variant="primary" size="sm" onClick={() => { if (rowPending.replaceId) moveBinding(command.id, rowPending.chord); else setCommandBinding(command.id, formatChord(rowPending.chord)); setPending(null) }}>{rowPending.replaceId ? 'Replace' : 'Use anyway'}</Button>
                <Button testId={`keyboard-cancel-${command.id}`} variant="ghost" size="sm" onClick={() => setPending(null)}>Cancel</Button>
              </>
            : <>
                <Button testId={`keyboard-record-${command.id}`} variant={isRecording ? 'primary' : 'ghost'} size="sm" onClick={() => isRecording ? stop() : start(command.id)}>{isRecording ? 'Listening…' : 'Record'}</Button>
                {chord && <Button testId={`keyboard-unassign-${command.id}`} variant="ghost" size="sm" onClick={() => { setPending(null); if (isRecording) stop(); setCommandBinding(command.id, null) }}>Unassign</Button>}
                {isCustomized(command.id) && <Button testId={`keyboard-reset-${command.id}`} variant="ghost" size="sm" onClick={() => { setPending(null); if (isRecording) stop(); resetCommandBinding(command.id) }}>Reset</Button>}
              </>}
        </Row>
      })}
      {!commands.length && <Row title="" description={`No shortcuts match “${query}”.`}><Button testId="keyboard-clear-search" variant="ghost" size="sm" onClick={() => setQuery('')}>Clear search</Button></Row>}
    </Section>
    <Section id="keyboard-builtins" title="Built-in shortcuts">
      <Row title="" description="These chords are fixed for now. A custom binding above shadows one while its command's surface is showing; the last matching rule wins." />
      {builtins.map((builtin) => {
        const chord = parseChord(builtin.chord)!
        return <Row key={`${builtin.chord}-${builtin.label}`} title={builtin.label} description="Everywhere">
          <Kbd keys={chordCaps(chord)} />
        </Row>
      })}
      {!builtins.length && <Row title="" description="No built-in shortcuts match your search." />}
    </Section>
    <div style={{ display: 'flex', justifyContent: 'center', paddingLeft: 40, paddingRight: 40 }}>
      <Label color={t.textSecondary} size={12} lineHeight={18}>Changes apply immediately and persist across restarts.</Label>
    </div>
  </>
}
