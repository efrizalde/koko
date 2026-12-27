import { describe, expect, test } from 'bun:test'
import {
  beginTidyNotes,
  claimTidyNotesCompleted,
  claimTidyNotesErrorSpeaker,
  clearTidyNotesResult,
  failTidyNotes,
  getTidyNotesState,
  mountTidyNotes,
  settleTidyNotes,
  tidyNotesBusyLine,
  tidyNotesKey,
  tidyNotesSpoken,
  tidyOfferFingerprint,
  unmountTidyNotes,
} from './tidyNotesSpoken.ts'

describe('tidyNotesSpoken', () => {
  test('idle stays silent and busy lines pin the count at press', () => {
    expect(tidyNotesSpoken(null, null)).toBe('')
    expect(tidyNotesBusyLine('start', 1)).toBe('Starting tidy for 1 note.')
    expect(tidyNotesBusyLine('snooze', 5)).toBe('Snoozing the tidy offer for 5 notes.')
  })

  test('failure wins word for word', () => {
    expect(tidyNotesSpoken('Could not start tidying', tidyNotesBusyLine('start', 5))).toBe('Could not start tidying.')
    expect(tidyNotesSpoken('Could not snooze this.', null)).toBe('Could not snooze this.')
  })
})

describe('tidy notes action store', () => {
  test('switch away and back during an action stays busy and blocks a duplicate', () => {
    const project = 'project-away-back'
    const fingerprint = tidyOfferFingerprint(['b', 'a'])
    mountTidyNotes(project, 'first')
    const generation = beginTidyNotes(project, 'first', 'start', 2, fingerprint)
    expect(generation).not.toBeNull()
    unmountTidyNotes(project, 'first')
    expect(getTidyNotesState(project).busy).toBe('start')
    mountTidyNotes(project, 'second')
    expect(getTidyNotesState(project).speaker).toBe('first')
    expect(beginTidyNotes(project, 'second', 'snooze', 2, fingerprint)).toBeNull()
    settleTidyNotes(project, generation!, null)
    expect(claimTidyNotesCompleted(project, 'first', fingerprint)).toBeNull()
    expect(claimTidyNotesCompleted(project, 'second', fingerprint)).toEqual({ action: 'start', offer: null })
    expect(claimTidyNotesCompleted(project, 'second', fingerprint)).toBeNull()
    unmountTidyNotes(project, 'second')
  })

  test('success settling while away is applied once on return to the same offer', () => {
    const project = 'project-success-away'
    const fingerprint = tidyOfferFingerprint(['a'])
    mountTidyNotes(project, 'first')
    const generation = beginTidyNotes(project, 'first', 'snooze', 1, fingerprint)!
    unmountTidyNotes(project, 'first')
    settleTidyNotes(project, generation, { stale: ['a'], offer: false })
    mountTidyNotes(project, 'second')
    expect(beginTidyNotes(project, 'second', 'start', 1, fingerprint)).toBeNull()
    expect(claimTidyNotesCompleted(project, 'second', fingerprint)).toEqual({
      action: 'snooze',
      offer: { stale: ['a'], offer: false },
    })
    expect(claimTidyNotesCompleted(project, 'second', fingerprint)).toBeNull()
    unmountTidyNotes(project, 'second')
  })

  test('failure settling while away is kept for return and spoken by the returning card', () => {
    const project = 'project-failure-away'
    const fingerprint = tidyOfferFingerprint(['a', 'b'])
    mountTidyNotes(project, 'first')
    const generation = beginTidyNotes(project, 'first', 'start', 2, fingerprint)!
    unmountTidyNotes(project, 'first')
    failTidyNotes(project, generation, 'Could not start tidying.')
    expect(getTidyNotesState(project).error).toBe('Could not start tidying.')
    expect(getTidyNotesState(project).speaker).toBeNull()
    mountTidyNotes(project, 'second')
    claimTidyNotesErrorSpeaker(project, 'second')
    expect(getTidyNotesState(project).speaker).toBe('second')
    unmountTidyNotes(project, 'second')
    clearTidyNotesResult(project)
    mountTidyNotes(project, 'third')
    expect(getTidyNotesState(project).error).toBeNull()
    unmountTidyNotes(project, 'third')
  })

  test('two panes share busy state and only the pressing pane speaks', () => {
    const project = 'project-two-panes'
    const fingerprint = tidyOfferFingerprint(['a'])
    mountTidyNotes(project, 'first')
    mountTidyNotes(project, 'second')
    const generation = beginTidyNotes(project, 'first', 'start', 1, fingerprint)!
    expect(getTidyNotesState(project).speaker).toBe('first')
    expect(beginTidyNotes(project, 'second', 'snooze', 1, fingerprint)).toBeNull()
    unmountTidyNotes(project, 'first')
    failTidyNotes(project, generation, 'Could not start tidying.')
    expect(getTidyNotesState(project).speaker).toBe('second')
    unmountTidyNotes(project, 'second')
    clearTidyNotesResult(project)
  })

  test('two panes both apply a settled success before either can act again', () => {
    const project = 'project-two-pane-success'
    const fingerprint = tidyOfferFingerprint(['a'])
    mountTidyNotes(project, 'first')
    mountTidyNotes(project, 'second')
    const generation = beginTidyNotes(project, 'first', 'start', 1, fingerprint)!
    settleTidyNotes(project, generation, null)
    expect(claimTidyNotesCompleted(project, 'first', fingerprint)).toEqual({ action: 'start', offer: null })
    expect(beginTidyNotes(project, 'second', 'start', 1, fingerprint)).toBeNull()
    expect(claimTidyNotesCompleted(project, 'second', fingerprint)).toEqual({ action: 'start', offer: null })
    expect(getTidyNotesState(project).completed).toBeNull()
    unmountTidyNotes(project, 'first')
    unmountTidyNotes(project, 'second')
  })

  test('a newer offer acknowledges a settled success without applying it', () => {
    const project = 'project-newer-offer'
    const fingerprint = tidyOfferFingerprint(['a'])
    mountTidyNotes(project, 'first')
    const generation = beginTidyNotes(project, 'first', 'snooze', 1, fingerprint)!
    unmountTidyNotes(project, 'first')
    settleTidyNotes(project, generation, { stale: ['a'], offer: false })
    mountTidyNotes(project, 'second')
    expect(claimTidyNotesCompleted(project, 'second', tidyOfferFingerprint(['a', 'b']))).toBeNull()
    expect(getTidyNotesState(project).completed).toBeNull()
    unmountTidyNotes(project, 'second')
  })

  test('failure speaker transfers when its pane unmounts beside another, then to a returning pane', () => {
    const project = 'project-speaker-transfer'
    const fingerprint = tidyOfferFingerprint(['a'])
    mountTidyNotes(project, 'first')
    mountTidyNotes(project, 'second')
    const generation = beginTidyNotes(project, 'first', 'start', 1, fingerprint)!
    failTidyNotes(project, generation, 'Could not start tidying.')
    expect(getTidyNotesState(project).speaker).toBe('first')
    unmountTidyNotes(project, 'first')
    expect(getTidyNotesState(project).speaker).toBe('second')
    unmountTidyNotes(project, 'second')
    expect(getTidyNotesState(project).speaker).toBeNull()
    mountTidyNotes(project, 'third')
    claimTidyNotesErrorSpeaker(project, 'third')
    expect(getTidyNotesState(project).speaker).toBe('third')
    unmountTidyNotes(project, 'third')
    clearTidyNotesResult(project)
  })

  test('same project on two machines is independent, two panes on one machine share', () => {
    const local = tidyNotesKey(undefined, 'shared-project')
    const remote = tidyNotesKey('studio', 'shared-project')
    const fingerprint = tidyOfferFingerprint(['a'])
    mountTidyNotes(local, 'local-first')
    mountTidyNotes(local, 'local-second')
    mountTidyNotes(remote, 'remote-first')
    const generation = beginTidyNotes(local, 'local-first', 'start', 1, fingerprint)!
    expect(beginTidyNotes(local, 'local-second', 'snooze', 1, fingerprint)).toBeNull()
    expect(getTidyNotesState(remote).busy).toBeNull()
    expect(beginTidyNotes(remote, 'remote-first', 'snooze', 1, fingerprint)).not.toBeNull()
    failTidyNotes(local, generation, 'Could not start tidying.')
    expect(getTidyNotesState(remote).error).toBeNull()
    unmountTidyNotes(local, 'local-first')
    unmountTidyNotes(local, 'local-second')
    unmountTidyNotes(remote, 'remote-first')
    clearTidyNotesResult(local)
    clearTidyNotesResult(remote)
  })

  test('another project is unaffected by a pending action', () => {
    const project = 'project-one'
    const other = 'project-two'
    mountTidyNotes(project, 'first')
    mountTidyNotes(other, 'second')
    const generation = beginTidyNotes(project, 'first', 'start', 1, tidyOfferFingerprint(['a']))!
    expect(getTidyNotesState(other).busy).toBeNull()
    expect(beginTidyNotes(other, 'second', 'snooze', 1, tidyOfferFingerprint(['b']))).not.toBeNull()
    failTidyNotes(project, generation, 'Could not start tidying.')
    unmountTidyNotes(project, 'first')
    unmountTidyNotes(other, 'second')
    clearTidyNotesResult(project)
  })
})
