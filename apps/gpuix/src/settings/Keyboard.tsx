// Settings › Keyboard (#35): every bindable command with its chord and
// context, unassigned commands included, plus a recorder. Recording
// validates the chord (a modifier is required except for function keys),
// warns about layout typing and built-in collisions, and names a conflicting
// command before a one-click replace moves the binding. Rows unassign and
// reset individually; the section resets all. Saved entries that do not
// parse are named in a dismissible warning with an open-config action, and
// their defaults stay in use. Bindings persist through
// `nav/keybindings.ts` and take effect at once. The built-in list below is
// the reference sheet: a custom binding shadows a built-in chord while its
// command's surface is showing, and yields everywhere else.
import { useEffect, useState } from 'react'
import { Button } from '../kit/Button.tsx'
import { Kbd } from '../kit/Kbd.tsx'
import { SearchField } from '../kit/SearchField.tsx'
import {
  BINDABLE_COMMANDS, BUILTIN_CHORDS, builtinCollision, chordCaps, chordFromEvent, chordOwners,
  commandChord, conflictingCommand, dismissDroppedBindings, droppedBindings, formatChord, isCustomized,
  matchesShortcutSearch, moveBinding, parseChord, resetAllBindings, resetCommandBinding, sameChord,
  searchCommands, setCommandBinding, useKeybindings, validateChord, type Chord,
} from '../nav/keybindings.ts'
import { addWindowKeyHandler } from '../nav/keys.ts'
import { shortcutLabel } from '../platform/keys.ts'
import { openTarget } from '../platform/os.ts'
import { toastProblem } from '../problems/toast.ts'
import { stateFilePath } from '../shell/persist.ts'
import { Label, useTheme } from '../ui.tsx'
import { Row, Section } from './controls.tsx'
import { keyboardSpoken } from './keyboardSpoken.ts'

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
  const [finding, setFinding] = useState(false)
  const [found, setFound] = useState<Chord | null>(null)
  const [findNote, setFindNote] = useState<string | null>(null)

  const stop = () => { setRecording(null); setError(null) }
  const start = (id: string) => { setPending(null); setError(null); setFinding(false); setFound(null); setRecording(id) }
  const stopFinding = () => { setFinding(false); setFound(null); setFindNote(null) }

  useEffect(() => {
    if (!recording) return
    return addWindowKeyHandler((event) => {
      const key = (event.key ?? '').toLowerCase()
      if (key === 'escape') { stop(); return true }
      if (key === 'backspace' || key === 'delete') { setCommandBinding(recording, null); stop(); return true }
      const chord = chordFromEvent(event)
      if (!chord) {
        // A modifier alone keeps waiting. A press the runtime matcher can
        // never match (AltGr text, the other command key) is named in the
        // row status instead of saving a binding that cannot fire.
        if (!['shift', 'alt', 'ctrl', 'control', 'cmd', 'command', 'meta', 'super', 'win'].includes(key)) {
          setError('That chord cannot be captured here; it types a character on this layout, or the system keeps it. Press another chord, or Escape to cancel.')
        }
        return true
      }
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

  // Press-to-find: capture chords without touching any binding. Escape
  // leaves the mode; each press refilters to that chord's owner.
  useEffect(() => {
    if (!finding) return
    return addWindowKeyHandler((event) => {
      const key = (event.key ?? '').toLowerCase()
      if (key === 'escape') { stopFinding(); return true }
      const chord = chordFromEvent(event)
      if (!chord) {
        // A modifier alone keeps waiting; anything else the shell kept from
        // us (the other command key) is named instead of staying silent.
        if (!['shift', 'alt', 'ctrl', 'control', 'cmd', 'command', 'meta', 'super', 'win'].includes(key)) {
          setFindNote('That chord cannot be captured here; the system or shell keeps it. Try another, or press Escape.')
        }
        return true
      }
      setFindNote(null)
      setFound(chord)
      return true
    })
  }, [finding])

  const owners = found ? chordOwners(found) : null
  const commands = owners ? owners.commands.map((owner) => owner.command) : searchCommands(query)
  const builtins = owners
    ? BUILTIN_CHORDS.filter((builtin) => sameChord(parseChord(builtin.chord)!, found!))
    : BUILTIN_CHORDS.filter((builtin) => matchesShortcutSearch(builtin.label, 'Everywhere', parseChord(builtin.chord), query))
  const dropped = droppedBindings()
  const anyCustom = dropped.length > 0 || BINDABLE_COMMANDS.some((command) => isCustomized(command.id))
  const spoken = keyboardSpoken({
    query, commands: commands.length, builtins: builtins.length, finding,
    foundChord: found ? chordLabel(found) : null,
    ownerLabels: owners?.commands.map((owner) => owner.command.label) ?? [],
    builtinLabels: owners ? builtins.map((builtin) => builtin.label) : [],
    findNote,
  })

  return <>
    <div testId="keyboard-announcer" role="status" aria-live="polite" aria-label={spoken} style={{ position: 'absolute', left: 0, top: 0, width: 1, height: 1, opacity: 0, pointerEvents: 'none' }} />
    <Section
      id="keyboard-shortcuts"
      title="Shortcuts"
      accessory={<Button testId="keyboard-reset-all" variant="ghost" size="sm" disabled={!anyCustom} onClick={() => { setPending(null); stop(); resetAllBindings() }}>Reset all</Button>}
    >
      {dropped.length > 0 && <Row searchId="skipped-shortcuts" title="Some saved shortcuts were skipped"
        testId="keyboard-dropped-warning"
        description={`These config entries could not be read, so their defaults are in use: ${dropped.join(', ')}. Fix them in the config file, then restart Koko.`}
      >
        <Button testId="keyboard-open-config" variant="ghost" size="sm" onClick={() => void openTarget(stateFilePath()).catch((error) => toastProblem(error, { action: 'open the config file' }))}>Open config file</Button>
        <Button testId="keyboard-dismiss-dropped" variant="ghost" size="sm" onClick={dismissDroppedBindings}>Dismiss</Button>
      </Row>}
      <Row wrap title="" description={finding
        ? findNote ?? (found
          ? `Showing what ${chordLabel(found)} does. Press another chord, or Escape to stop.`
          : 'Press a chord to see what it does. Escape stops; nothing is changed.')
        : 'Select Record, then press a chord. Escape cancels; Backspace unassigns. A modifier is required except for function keys.'}>
        <SearchField testId="keyboard-search" label="Search shortcuts" placeholder="Search shortcuts…" value={query} onChange={(value) => { stopFinding(); setQuery(value) }} width={220} />
        <Button testId="keyboard-press-find" variant={finding ? 'primary' : 'ghost'} size="sm" onClick={() => finding ? stopFinding() : (stop(), setPending(null), setQuery(''), setFound(null), setFindNote(null), setFinding(true))}>{finding ? 'Listening…' : 'Press to find'}</Button>
      </Row>
      {owners && found && !owners.commands.length && !owners.builtins.length && <Row title={`${chordLabel(found)} is unassigned`} description="No command or built-in shortcut uses this chord, so it is free to record.">
        <Button testId="keyboard-find-clear" variant="ghost" size="sm" onClick={stopFinding}>Clear</Button>
      </Row>}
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
      {!owners && !commands.length && <Row title="" description={`No shortcuts match “${query}”.`}><Button testId="keyboard-clear-search" variant="ghost" size="sm" onClick={() => setQuery('')}>Clear search</Button></Row>}
    </Section>
    <Section id="keyboard-builtins" title="Built-in shortcuts">
      <Row title="" description="These chords are fixed for now. A custom binding above shadows one while its command's surface is showing; the last matching rule wins." />
      {builtins.map((builtin) => {
        const chord = parseChord(builtin.chord)!
        return <Row key={`${builtin.chord}-${builtin.label}`} title={builtin.label} description={owners ? 'Built-in · Everywhere' : 'Everywhere'}>
          <Kbd keys={chordCaps(chord)} />
        </Row>
      })}
      {!owners && !builtins.length && <Row title="" description="No built-in shortcuts match your search." />}
    </Section>
    <div style={{ display: 'flex', justifyContent: 'center', paddingLeft: 40, paddingRight: 40 }}>
      <Label color={t.textSecondary} size={12} lineHeight={18}>Changes apply immediately and persist across restarts.</Label>
    </div>
  </>
}
