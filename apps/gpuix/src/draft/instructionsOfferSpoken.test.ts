import { afterEach, expect, test } from 'bun:test'
import {
  INSTRUCTIONS_SPOKEN_HOLD_MS,
  beginInstructionsCreate,
  claimInstructionsSpoken,
  clearFailedInstructionsCreate,
  clearSettledInstructionsOffers,
  deliverInstructionsSpoken,
  dismissInstructionsDone,
  dismissInstructionsOffer,
  failInstructionsCreate,
  finishInstructionsCreate,
  instructionsAction,
  instructionsDoneEventId,
  instructionsFailureEventId,
  instructionsOfferEventId,
  instructionsOfferLine,
  instructionsSpokenHead,
  queueInstructionsSpoken,
  releaseInstructionsSpoken,
  resetInstructionsOfferSpoken,
} from './instructionsOfferSpoken.ts'

afterEach(resetInstructionsOfferSpoken)

const offer = (projectId = 'group-a', missing = ['AGENTS.md', 'CLAUDE.md'], line = 'Add shared instructions for this group? Body.') => ({
  id: instructionsOfferEventId(projectId, missing),
  projectId,
  line,
})

test('the offer line is the visible title and body, preview contents stay out', () => {
  expect(instructionsOfferLine('Add shared instructions for this group?', 'Agents start in acme.'))
    .toBe('Add shared instructions for this group? Agents start in acme.')
})

test('one pane claims the offer, a leaving or hiding owner hands it over, delivered never repeats', () => {
  const event = offer()
  queueInstructionsSpoken(event)
  expect(claimInstructionsSpoken(event.id, event.line, 'pane-a')).toBe('pending')
  expect(claimInstructionsSpoken(event.id, event.line, 'pane-b')).toBe('other')
  releaseInstructionsSpoken(event.id, 'pane-a')
  expect(claimInstructionsSpoken(event.id, event.line, 'pane-b')).toBe('pending')
  expect(deliverInstructionsSpoken(event.id, event.line, 'pane-a')).toBe(false)
  expect(deliverInstructionsSpoken(event.id, event.line, 'pane-b', 1000)).toBe(true)
  releaseInstructionsSpoken(event.id, 'pane-b')
  expect(claimInstructionsSpoken(event.id, event.line, 'pane-a')).toBe('other')
  expect(instructionsSpokenHead('group-a', 1000)).toEqual(event)
  expect(instructionsSpokenHead('group-a', 1000 + INSTRUCTIONS_SPOKEN_HOLD_MS)).toBeNull()
})

test('dismissing the offer suppresses its line in every pane, even one that queues it later', () => {
  const event = offer()
  queueInstructionsSpoken(event)
  expect(claimInstructionsSpoken(event.id, event.line, 'pane-a')).toBe('pending')
  dismissInstructionsOffer('group-a')
  expect(instructionsSpokenHead('group-a')).toBeNull()
  expect(claimInstructionsSpoken(event.id, event.line, 'pane-b')).toBe('other')
  expect(deliverInstructionsSpoken(event.id, event.line, 'pane-a')).toBe(false)
  queueInstructionsSpoken(event)
  expect(instructionsSpokenHead('group-a')).toBeNull()

  // A file appears before the dismissed flag lands, so a later pane queues
  // a changed missing set. The project dismissal still holds.
  queueInstructionsSpoken(offer('group-a', ['CLAUDE.md'], 'Title. One missing.'))
  expect(instructionsSpokenHead('group-a')).toBeNull()

  // Dismissed before any pane queued the line: the tombstone still holds,
  // in the reverse direction too.
  dismissInstructionsOffer('group-b')
  queueInstructionsSpoken(offer('group-b', ['AGENTS.md']))
  expect(instructionsSpokenHead('group-b')).toBeNull()
  queueInstructionsSpoken(offer('group-b', ['AGENTS.md', 'CLAUDE.md']))
  expect(instructionsSpokenHead('group-b')).toBeNull()

  // Another project is untouched.
  queueInstructionsSpoken(offer('group-c'))
  expect(instructionsSpokenHead('group-c')?.projectId).toBe('group-c')
})

test('updated offer words replace a pending line and never revive a delivered one', () => {
  const first = offer('group-a', ['AGENTS.md'], 'Title. Old body.')
  const updated = offer('group-a', ['AGENTS.md'], 'Title. New body.')
  queueInstructionsSpoken(first)
  expect(claimInstructionsSpoken(first.id, first.line, 'pane-a')).toBe('pending')
  queueInstructionsSpoken(updated)
  expect(instructionsSpokenHead('group-a')).toEqual(updated)
  expect(deliverInstructionsSpoken(first.id, first.line, 'pane-a')).toBe(false)
  expect(deliverInstructionsSpoken(updated.id, updated.line, 'pane-a', 1000)).toBe(true)
  queueInstructionsSpoken(offer('group-a', ['AGENTS.md'], 'Title. Later body.'))
  expect(instructionsSpokenHead('group-a', 1000 + INSTRUCTIONS_SPOKEN_HOLD_MS)).toBeNull()
})

test('a changed missing set supersedes the pending offer for the old set', () => {
  const both = offer('group-a', ['AGENTS.md', 'CLAUDE.md'], 'Title. Both missing.')
  const one = offer('group-a', ['CLAUDE.md'], 'Title. One missing.')
  queueInstructionsSpoken(both)
  expect(claimInstructionsSpoken(both.id, both.line, 'pane-a')).toBe('pending')
  queueInstructionsSpoken(one)
  expect(deliverInstructionsSpoken(both.id, both.line, 'pane-a')).toBe(false)
  expect(instructionsSpokenHead('group-a')).toEqual(one)
})

test('starting a create supersedes the offer and a second pane cannot create twice', () => {
  const event = offer()
  queueInstructionsSpoken(event)
  expect(claimInstructionsSpoken(event.id, event.line, 'pane-a')).toBe('pending')
  expect(beginInstructionsCreate('group-a')).toBe(1)
  expect(beginInstructionsCreate('group-a')).toBeNull()
  expect(deliverInstructionsSpoken(event.id, event.line, 'pane-a')).toBe(false)
  expect(instructionsSpokenHead('group-a')).toBeNull()
  expect(instructionsAction('group-a')).toEqual({ attempt: 1, phase: 'busy' })
})

test('a failure queues behind a delivered offer hold and the same failure speaks again on retry', () => {
  const event = offer()
  queueInstructionsSpoken(event)
  expect(claimInstructionsSpoken(event.id, event.line, 'pane-a')).toBe('pending')
  expect(deliverInstructionsSpoken(event.id, event.line, 'pane-a', 1000)).toBe(true)
  const attempt = beginInstructionsCreate('group-a')!
  failInstructionsCreate('group-a', attempt, 'Could not add the instructions.')
  expect(instructionsSpokenHead('group-a', 1000)).toEqual(event)
  const failure = { id: instructionsFailureEventId('group-a', attempt), projectId: 'group-a', line: 'Could not add the instructions.' }
  expect(instructionsSpokenHead('group-a', 1000 + INSTRUCTIONS_SPOKEN_HOLD_MS)).toEqual(failure)
  expect(claimInstructionsSpoken(failure.id, failure.line, 'pane-b')).toBe('pending')
  expect(deliverInstructionsSpoken(failure.id, failure.line, 'pane-b', 2000)).toBe(true)

  const retry = beginInstructionsCreate('group-a')!
  expect(retry).toBe(2)
  failInstructionsCreate('group-a', retry, 'Could not add the instructions.')
  expect(instructionsSpokenHead('group-a', 2000 + INSTRUCTIONS_SPOKEN_HOLD_MS))
    .toEqual({ id: instructionsFailureEventId('group-a', retry), projectId: 'group-a', line: 'Could not add the instructions.' })
})

test('hiding after a failure suppresses its line and clears the action', () => {
  const attempt = beginInstructionsCreate('group-a')!
  failInstructionsCreate('group-a', attempt, 'Could not add the instructions.')
  clearFailedInstructionsCreate('group-a')
  expect(instructionsAction('group-a')).toBeNull()
  expect(instructionsSpokenHead('group-a')).toBeNull()
  queueInstructionsSpoken({ id: instructionsFailureEventId('group-a', attempt), projectId: 'group-a', line: 'Could not add the instructions.' })
  expect(instructionsSpokenHead('group-a')).toBeNull()
})

test('a landed create queues the confirmation and dismissing before delivery suppresses it', () => {
  const attempt = beginInstructionsCreate('group-a')!
  finishInstructionsCreate('group-a', attempt, ['AGENTS.md', 'CLAUDE.md'], 'Created AGENTS.md and CLAUDE.md in acme. New chats use them.')
  expect(instructionsAction('group-a')?.phase).toBe('done')
  expect(instructionsSpokenHead('group-a')?.id).toBe(instructionsDoneEventId('group-a', attempt))
  dismissInstructionsDone('group-a')
  expect(instructionsAction('group-a')?.doneDismissed).toBe(true)
  expect(instructionsSpokenHead('group-a')).toBeNull()
})

test('projects queue independently and a fresh offer speaks after the files were there', () => {
  queueInstructionsSpoken(offer('group-a'))
  queueInstructionsSpoken(offer('group-b'))
  const attempt = beginInstructionsCreate('group-a')!
  finishInstructionsCreate('group-a', attempt, ['AGENTS.md'], 'Created AGENTS.md in acme. New chats use them.')
  expect(instructionsSpokenHead('group-b')?.projectId).toBe('group-b')
  dismissInstructionsDone('group-a')
  // Status now shows no missing files, then one is removed later.
  clearSettledInstructionsOffers('group-a')
  queueInstructionsSpoken(offer('group-a', ['AGENTS.md'], 'Add shared instructions for this group? Fresh body.'))
  expect(instructionsSpokenHead('group-a')?.line).toBe('Add shared instructions for this group? Fresh body.')
})
