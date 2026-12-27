import { afterEach, expect, test } from 'bun:test'
import type { CardModel } from './model.ts'
import {
  approvalAskKey,
  approvalAskSpoken,
  approvalHead,
  claimApprovalSpoken,
  deliverApprovalSpoken,
  offerApprovalAsk,
  offerApprovalBusy,
  offerApprovalError,
  offerApprovalExpanded,
  offerApprovalHighlight,
  offerApprovalNote,
  releaseApprovalSilence,
  releaseApprovalSpoken,
  resetApprovalSpoken,
  retainApprovalSpoken,
  settleApprovalSpoken,
  silenceApprovalSpoken,
  syncApprovalExpanded,
  syncApprovalHighlight,
} from './approvalSpoken.ts'
import { wellExpandable } from './Card.tsx'

afterEach(resetApprovalSpoken)

const commandCard: CardModel = {
  kind: 'command', glyph: 'terminal', agent: 'Claude', title: 'Run this command?',
  well: { kind: 'command', command: 'TOKEN=secret-value bun test' },
  rows: [
    { id: 'once', label: [{ text: 'Run once' }], action: { kind: 'decide', decision: { decision: 'allow_once' } } },
    { id: 'session', label: [{ text: 'Allow ' }, { text: 'bun test', code: true }, { text: ' commands for this session' }], description: 'Until the permission mode changes', action: { kind: 'decide', decision: { decision: 'allow_always' } } },
    { id: 'decline', label: [{ text: 'Decline and tell Claude what to do instead' }], action: { kind: 'decline' } },
  ],
}

test('the ask speaks title, queue, and exact choices, never the command', () => {
  const line = approvalAskSpoken(commandCard, 3, true)
  expect(line).toContain('1 of 3. Run this command?')
  expect(line).toContain('The command is in the card above the choices.')
  expect(line).toContain('1. Run once 2. Allow bun test commands for this session. Until the permission mode changes 3. Decline and tell Claude what to do instead')
  expect(line).not.toContain('secret-value')
  expect(approvalAskSpoken(commandCard, 1, false)).toContain('You can answer in a moment.')
})

test('a file and grant targets speak, since they name the object approved', () => {
  const file: CardModel = { ...commandCard, kind: 'edit', title: 'Apply this edit?', well: { kind: 'diff', diff: { path: 'src/app.ts', added: 4, removed: 2, lines: [] } } }
  expect(approvalAskSpoken(file, 1, true)).toContain('File: src/app.ts. 4 added, 2 removed.')
  const grant: CardModel = { ...commandCard, kind: 'grant', title: 'Grant these permissions?', well: { kind: 'grants', lines: [{ name: 'Network access', target: 'example.com', glyph: 'network' }] } }
  expect(approvalAskSpoken(grant, 1, true)).toContain('Network access: example.com.')
})

test('one pane claims the ask, a leaving owner hands it over, delivered never repeats', () => {
  const key = approvalAskKey(commandCard, 1, true)
  offerApprovalAsk('approval-a', key, approvalAskSpoken(commandCard, 1, true))
  offerApprovalAsk('approval-a', key, approvalAskSpoken(commandCard, 1, true))
  expect(claimApprovalSpoken('approval-a', 'pane-a')).toBe('pending')
  expect(claimApprovalSpoken('approval-a', 'pane-b')).toBe('other')
  releaseApprovalSpoken('approval-a', 'pane-a')
  expect(claimApprovalSpoken('approval-a', 'pane-b')).toBe('pending')
  const head = approvalHead('approval-a')!
  expect(deliverApprovalSpoken('approval-a', head.id, 'pane-a')).toBe(false)
  expect(deliverApprovalSpoken('approval-a', head.id, 'pane-b')).toBe(true)
  // While the delivered owner stays, no second pane fills the same line.
  expect(claimApprovalSpoken('approval-a', 'pane-a')).toBe('other')
  // The owner leaving inside the hold transfers the delivered line to a remaining pane.
  releaseApprovalSpoken('approval-a', 'pane-b')
  expect(claimApprovalSpoken('approval-a', 'pane-a')).toBe('delivered')
  expect(claimApprovalSpoken('approval-a', 'pane-b')).toBe('other')
  // The same card returning offers nothing new; an updated queue count does.
  offerApprovalAsk('approval-a', key, approvalAskSpoken(commandCard, 1, true))
  expect(approvalHead('approval-a')?.id).toBe(head.id)
})

test('sending supersedes an undelivered ask, a fast failure holds behind it, repeat failure is fresh', async () => {
  offerApprovalAsk('approval-a', 'ask', 'Run this command?')
  offerApprovalBusy('approval-a', 0, 'Sending your choice: Run once.')
  expect(approvalHead('approval-a')?.text).toBe('Sending your choice: Run once.')
  claimApprovalSpoken('approval-a', 'pane-a')
  const busy = approvalHead('approval-a')!
  deliverApprovalSpoken('approval-a', busy.id, 'pane-a')
  offerApprovalError('approval-a', 'Unable to send your choice. Check the connection and pick again.')
  expect(approvalHead('approval-a')?.id).toBe(busy.id)
  await Bun.sleep(650)
  const failure = approvalHead('approval-a')!
  expect(failure.text).toContain('Unable to send your choice.')
  claimApprovalSpoken('approval-a', 'pane-b')
  deliverApprovalSpoken('approval-a', failure.id, 'pane-b')
  // Retry the same row: a fresh busy line, then the same failure words as a fresh line.
  offerApprovalBusy('approval-a', 0, 'Sending your choice: Run once.')
  await Bun.sleep(650)
  const retry = approvalHead('approval-a')!
  expect(retry.text).toBe('Sending your choice: Run once.')
  expect(retry.id).toBeGreaterThan(failure.id)
  claimApprovalSpoken('approval-a', 'pane-a')
  deliverApprovalSpoken('approval-a', retry.id, 'pane-a')
  offerApprovalError('approval-a', 'Unable to send your choice. Check the connection and pick again.')
  await Bun.sleep(650)
  expect(approvalHead('approval-a')?.id).toBeGreaterThan(retry.id)
})

test('the decline note supersedes the ask, closing re-offers it, reopening speaks again', async () => {
  offerApprovalAsk('approval-a', 'ask', 'Run this command?')
  expect(offerApprovalNote('approval-a', true, 'Tell Claude what to do instead.')).toBe(false)
  expect(approvalHead('approval-a')?.text).toBe('Tell Claude what to do instead.')
  expect(offerApprovalNote('approval-a', true, 'Tell Claude what to do instead.')).toBe(false)
  claimApprovalSpoken('approval-a', 'pane-a')
  const note = approvalHead('approval-a')!
  deliverApprovalSpoken('approval-a', note.id, 'pane-a')
  expect(offerApprovalNote('approval-a', false, '')).toBe(true)
  offerApprovalAsk('approval-a', 'ask', 'Run this command?', true)
  await Bun.sleep(650)
  expect(approvalHead('approval-a')?.text).toBe('Run this command?')
})

test('highlight and expanded first sightings stay silent, moves speak the latest only', async () => {
  offerApprovalAsk('approval-a', 'ask', 'Run this command?')
  offerApprovalHighlight('approval-a', 0, '1. Run once')
  offerApprovalExpanded('approval-a', false)
  expect(approvalHead('approval-a')?.text).toBe('Run this command?')
  claimApprovalSpoken('approval-a', 'pane-a')
  deliverApprovalSpoken('approval-a', approvalHead('approval-a')!.id, 'pane-a')
  offerApprovalHighlight('approval-a', 1, '2. Allow for this session')
  offerApprovalHighlight('approval-a', 2, '3. Decline')
  offerApprovalExpanded('approval-a', true)
  await Bun.sleep(650)
  expect(approvalHead('approval-a')?.text).toBe('3. Decline')
  claimApprovalSpoken('approval-a', 'pane-b')
  deliverApprovalSpoken('approval-a', approvalHead('approval-a')!.id, 'pane-b')
  await Bun.sleep(650)
  expect(approvalHead('approval-a')?.text).toBe('Showing all lines.')
})

test('the floor lifting speaks ready only after its full ask delivered, else the full ask', async () => {
  const floorKey = approvalAskKey(commandCard, 1, false)
  const key = approvalAskKey(commandCard, 1, true)
  // Undelivered floor ask: the full ask with its choices replaces it.
  offerApprovalAsk('approval-a', floorKey, approvalAskSpoken(commandCard, 1, false))
  offerApprovalAsk('approval-a', key, approvalAskSpoken(commandCard, 1, true), false, { key: floorKey, ready: 'You can answer now.' })
  expect(approvalHead('approval-a')?.text).toContain('Choices: 1. Run once')
  expect(approvalHead('approval-a')?.text).not.toContain('You can answer')
  // Delivered floor ask: one short ready line behind its hold.
  offerApprovalAsk('approval-b', floorKey, approvalAskSpoken(commandCard, 1, false))
  claimApprovalSpoken('approval-b', 'pane-a')
  deliverApprovalSpoken('approval-b', approvalHead('approval-b')!.id, 'pane-a')
  offerApprovalAsk('approval-b', key, approvalAskSpoken(commandCard, 1, true), false, { key: floorKey, ready: 'You can answer now.' })
  await Bun.sleep(650)
  expect(approvalHead('approval-b')?.text).toBe('You can answer now.')
  // A changed card shape is a full ask again, never the ready line.
  claimApprovalSpoken('approval-b', 'pane-a')
  deliverApprovalSpoken('approval-b', approvalHead('approval-b')!.id, 'pane-a')
  offerApprovalAsk('approval-b', 'changed', 'Changed ask.', false, { key: floorKey, ready: 'You can answer now.' })
  await Bun.sleep(650)
  expect(approvalHead('approval-b')?.text).toBe('Changed ask.')
})

test('closing the decline note or cancelling silences an undelivered prompt', async () => {
  offerApprovalAsk('approval-a', 'ask', 'Run this command?')
  claimApprovalSpoken('approval-a', 'pane-a')
  deliverApprovalSpoken('approval-a', approvalHead('approval-a')!.id, 'pane-a')
  await Bun.sleep(650)
  offerApprovalNote('approval-a', true, 'Tell Claude what to do instead.')
  expect(approvalHead('approval-a')?.text).toContain('Tell Claude')
  expect(offerApprovalNote('approval-a', false, '')).toBe(true)
  offerApprovalAsk('approval-a', 'ask', 'Run this command?', true)
  expect(approvalHead('approval-a')?.text).toBe('Run this command?')
  // Cancel: undelivered ask, highlight, and expanded never speak, and a returning card offers the ask again.
  offerApprovalHighlight('approval-a', 0, '1. Run once')
  offerApprovalHighlight('approval-a', 1, '2. Allow for this session')
  silenceApprovalSpoken('approval-a')
  expect(approvalHead('approval-a')).toBeNull()
  // While the cancel runs, and after it lands, nothing offers: ask, prompt, highlight, well, busy, failure.
  offerApprovalAsk('approval-a', 'ask', 'Run this command?')
  offerApprovalNote('approval-a', true, 'Tell Claude what to do instead.')
  offerApprovalHighlight('approval-a', 2, '3. Decline')
  offerApprovalExpanded('approval-a', true)
  offerApprovalBusy('approval-a', 0, 'Sending your choice: Run once.')
  offerApprovalError('approval-a', 'Unable to send your choice.')
  expect(approvalHead('approval-a')).toBeNull()
  // A failed cancel releases the silence and the card re-offers its current ask, once.
  releaseApprovalSilence('approval-a')
  offerApprovalAsk('approval-a', 'ask', 'Run this command?')
  offerApprovalAsk('approval-a', 'ask', 'Run this command?')
  expect(approvalHead('approval-a')?.text).toBe('Run this command?')
})

test('highlight speaks after a failure, expanded speaks in every phase, failure supersedes both', async () => {
  offerApprovalAsk('approval-a', 'ask', 'Run this command?')
  offerApprovalHighlight('approval-a', 0, '1. Run once')
  offerApprovalExpanded('approval-a', false)
  claimApprovalSpoken('approval-a', 'pane-a')
  deliverApprovalSpoken('approval-a', approvalHead('approval-a')!.id, 'pane-a')
  await Bun.sleep(650)
  // Sending, then expanding while sending, then the failure: the failure wins over the expanded feedback.
  offerApprovalBusy('approval-a', 0, 'Sending your choice: Run once.')
  offerApprovalExpanded('approval-a', true)
  offerApprovalError('approval-a', 'Unable to send your choice. Check the connection and pick again.')
  claimApprovalSpoken('approval-a', 'pane-a')
  deliverApprovalSpoken('approval-a', approvalHead('approval-a')!.id, 'pane-a')
  await Bun.sleep(650)
  expect(approvalHead('approval-a')?.text).toContain('Unable to send your choice.')
  claimApprovalSpoken('approval-a', 'pane-b')
  deliverApprovalSpoken('approval-a', approvalHead('approval-a')!.id, 'pane-b')
  await Bun.sleep(650)
  expect(approvalHead('approval-a')).toBeNull()
  // After the failure the rows stay answerable: moves and the well toggle speak.
  offerApprovalHighlight('approval-a', 1, '2. Allow for this session')
  expect(approvalHead('approval-a')?.text).toBe('2. Allow for this session')
  claimApprovalSpoken('approval-a', 'pane-a')
  deliverApprovalSpoken('approval-a', approvalHead('approval-a')!.id, 'pane-a')
  offerApprovalExpanded('approval-a', false)
  await Bun.sleep(650)
  expect(approvalHead('approval-a')?.text).toBe('Showing less.')
  // With the note open the toggle still speaks, behind the prompt.
  claimApprovalSpoken('approval-a', 'pane-a')
  deliverApprovalSpoken('approval-a', approvalHead('approval-a')!.id, 'pane-a')
  await Bun.sleep(650)
  offerApprovalNote('approval-a', true, 'Tell Claude what to do instead.')
  offerApprovalExpanded('approval-a', true)
  claimApprovalSpoken('approval-a', 'pane-a')
  deliverApprovalSpoken('approval-a', approvalHead('approval-a')!.id, 'pane-a')
  await Bun.sleep(650)
  expect(approvalHead('approval-a')?.text).toBe('Showing all lines.')
})

test('a failed cancel re-offers the current phase: idle ask, note prompt, failure once', async () => {
  // Idle: the ask speaks again for the retry, with its current words, never the stale decline prompt.
  offerApprovalAsk('approval-a', 'ask', 'Run this command? Choices: 1. Run once')
  claimApprovalSpoken('approval-a', 'pane-a')
  deliverApprovalSpoken('approval-a', approvalHead('approval-a')!.id, 'pane-a')
  await Bun.sleep(650)
  offerApprovalNote('approval-a', true, 'Tell Claude what to do instead.')
  expect(offerApprovalNote('approval-a', false, '')).toBe(true)
  offerApprovalAsk('approval-a', 'ask', 'Run this command? Choices: 1. Run once', true)
  silenceApprovalSpoken('approval-a')
  expect(approvalHead('approval-a')).toBeNull()
  releaseApprovalSilence('approval-a')
  offerApprovalAsk('approval-a', 'ask-current', 'Run this command? Choices: 1. Run once, 2. Decline')
  expect(approvalHead('approval-a')?.text).toBe('Run this command? Choices: 1. Run once, 2. Decline')
  claimApprovalSpoken('approval-a', 'pane-b')
  deliverApprovalSpoken('approval-a', approvalHead('approval-a')!.id, 'pane-b')
  await Bun.sleep(650)
  expect(approvalHead('approval-a')).toBeNull()
  // Note open: the prompt is the current phase, so it re-offers and the ask stays silent.
  offerApprovalNote('approval-b', true, 'Tell Claude what to do instead.')
  silenceApprovalSpoken('approval-b')
  releaseApprovalSilence('approval-b')
  offerApprovalNote('approval-b', true, 'Tell Claude what to do instead. Return to send your note.')
  expect(approvalHead('approval-b')?.text).toContain('Return to send your note.')
  claimApprovalSpoken('approval-b', 'pane-a')
  deliverApprovalSpoken('approval-b', approvalHead('approval-b')!.id, 'pane-a')
  await Bun.sleep(650)
  expect(approvalHead('approval-b')).toBeNull()
})

test('a failed cancel speaks an undelivered failure once, a delivered failure never twice', async () => {
  // Undelivered: the failure is still owed, so it speaks after the failed cancel, once.
  offerApprovalBusy('approval-a', 0, 'Sending your choice: Run once.')
  offerApprovalError('approval-a', 'Unable to send your choice. Check the connection and pick again.')
  silenceApprovalSpoken('approval-a')
  releaseApprovalSilence('approval-a')
  offerApprovalError('approval-a', 'Unable to send your choice. Check the connection and pick again.')
  offerApprovalError('approval-a', 'Unable to send your choice. Check the connection and pick again.')
  expect(approvalHead('approval-a')?.text).toContain('Unable to send your choice.')
  claimApprovalSpoken('approval-a', 'pane-a')
  deliverApprovalSpoken('approval-a', approvalHead('approval-a')!.id, 'pane-a')
  await Bun.sleep(650)
  expect(approvalHead('approval-a')).toBeNull()
  // Delivered before the cancel: the marker holds, so only the ask re-offers.
  offerApprovalError('approval-b', 'Unable to send your choice.')
  claimApprovalSpoken('approval-b', 'pane-a')
  deliverApprovalSpoken('approval-b', approvalHead('approval-b')!.id, 'pane-a')
  await Bun.sleep(650)
  silenceApprovalSpoken('approval-b')
  releaseApprovalSilence('approval-b')
  offerApprovalError('approval-b', 'Unable to send your choice.')
  expect(approvalHead('approval-b')).toBeNull()
  offerApprovalAsk('approval-b', 'ask', 'Run this command?')
  expect(approvalHead('approval-b')?.text).toBe('Run this command?')
})

test('a remount syncs highlight and well silently, later moves speak', async () => {
  offerApprovalAsk('approval-a', 'ask', 'Run this command?')
  offerApprovalHighlight('approval-a', 2, '3. Decline')
  offerApprovalExpanded('approval-a', true)
  claimApprovalSpoken('approval-a', 'pane-a')
  deliverApprovalSpoken('approval-a', approvalHead('approval-a')!.id, 'pane-a')
  await Bun.sleep(650)
  // The card left and returned with its state reset: syncing the remount offers nothing stale.
  syncApprovalHighlight('approval-a', 0)
  syncApprovalExpanded('approval-a', false)
  expect(approvalHead('approval-a')).toBeNull()
  offerApprovalHighlight('approval-a', 1, '2. Allow for this session')
  expect(approvalHead('approval-a')?.text).toBe('2. Allow for this session')
})

test('a newer sending line supersedes an undelivered one', () => {
  offerApprovalBusy('approval-a', 0, 'Sending your choice: Run once.')
  offerApprovalBusy('approval-a', 2, 'Sending your choice: Decline.')
  expect(approvalHead('approval-a')?.text).toBe('Sending your choice: Decline.')
})


test('a landed send clears its undelivered busy line, so a decline return stays silent and locked', async () => {
  offerApprovalNote('approval-a', true, 'Tell Claude what to do instead.')
  claimApprovalSpoken('approval-a', 'pane-a')
  deliverApprovalSpoken('approval-a', approvalHead('approval-a')!.id, 'pane-a')
  offerApprovalBusy('approval-a', 2, 'Sending your choice: Decline.')
  // Sole pane leaves before the busy line fills and the send lands while away.
  releaseApprovalSpoken('approval-a', 'pane-a')
  settleApprovalSpoken('approval-a')
  await Bun.sleep(650)
  expect(approvalHead('approval-a')).toBeNull()
  // Returning offers nothing: no stale busy line, no ask, no prompt, no failure.
  offerApprovalBusy('approval-a', 2, 'Sending your choice: Decline.')
  offerApprovalAsk('approval-a', 'ask', 'Run this command?')
  offerApprovalNote('approval-a', true, 'Tell Claude what to do instead.')
  offerApprovalError('approval-a', 'Unable to send your choice.')
  expect(approvalHead('approval-a')).toBeNull()
})

test('bounded idle cleanup retains a mounted idle card, then evicts it after release', async () => {
  const leave = retainApprovalSpoken('approval-mounted')
  offerApprovalAsk('approval-mounted', 'ask', 'Mounted ask.')
  claimApprovalSpoken('approval-mounted', 'pane-a')
  deliverApprovalSpoken('approval-mounted', approvalHead('approval-mounted')!.id, 'pane-a')
  await Bun.sleep(650)
  for (let i = 0; i < 40; i++) syncApprovalHighlight(`approval-idle-${i}`, 0)
  // Still mounted and idle: the claim survives, so the same ask never repeats.
  offerApprovalAsk('approval-mounted', 'ask', 'Mounted ask.')
  expect(approvalHead('approval-mounted')).toBeNull()
  leave()
  leave()
  for (let i = 40; i < 80; i++) syncApprovalHighlight(`approval-idle-${i}`, 0)
  offerApprovalAsk('approval-mounted', 'ask', 'Mounted ask.')
  expect(approvalHead('approval-mounted')?.text).toBe('Mounted ask.')
})

test('the sole pane leaving and returning preserves ask, note, busy, and failure claims', async () => {
  offerApprovalAsk('approval-a', 'ask', 'Run this command?')
  claimApprovalSpoken('approval-a', 'pane-a')
  deliverApprovalSpoken('approval-a', approvalHead('approval-a')!.id, 'pane-a')
  await Bun.sleep(650)
  offerApprovalNote('approval-a', true, 'Tell Claude what to do instead.')
  claimApprovalSpoken('approval-a', 'pane-a')
  // Sole pane leaves before the prompt fills; returning claims the same line, and the ask does not repeat.
  releaseApprovalSpoken('approval-a', 'pane-a')
  offerApprovalAsk('approval-a', 'ask', 'Run this command?')
  expect(approvalHead('approval-a')?.text).toContain('Tell Claude')
  expect(claimApprovalSpoken('approval-a', 'pane-return')).toBe('pending')
  deliverApprovalSpoken('approval-a', approvalHead('approval-a')!.id, 'pane-return')
  await Bun.sleep(650)
  // Send in flight while away, failure while away: returning offers the exact failure once.
  offerApprovalBusy('approval-a', 2, 'Sending your choice: Decline.')
  claimApprovalSpoken('approval-a', 'pane-return')
  deliverApprovalSpoken('approval-a', approvalHead('approval-a')!.id, 'pane-return')
  await Bun.sleep(650)
  releaseApprovalSpoken('approval-a', 'pane-return')
  offerApprovalError('approval-a', 'Unable to send your choice. Check the connection and pick again.')
  offerApprovalError('approval-a', 'Unable to send your choice. Check the connection and pick again.')
  expect(claimApprovalSpoken('approval-a', 'pane-back')).toBe('pending')
  expect(approvalHead('approval-a')?.text).toContain('Unable to send your choice.')
})

test('bounded idle cleanup evicts idle approvals, never undelivered, sending, or cancelling claims', async () => {
  offerApprovalAsk('approval-undelivered', 'ask', 'Undelivered ask.')
  offerApprovalBusy('approval-sending', 0, 'Sending your choice: Run once.')
  claimApprovalSpoken('approval-sending', 'pane-a')
  deliverApprovalSpoken('approval-sending', approvalHead('approval-sending')!.id, 'pane-a')
  await Bun.sleep(650)
  offerApprovalNote('approval-cancelling', true, 'Tell Claude what to do instead.')
  silenceApprovalSpoken('approval-cancelling')
  offerApprovalAsk('approval-idle-oldest', 'ask', 'Idle ask.')
  claimApprovalSpoken('approval-idle-oldest', 'pane-a')
  deliverApprovalSpoken('approval-idle-oldest', approvalHead('approval-idle-oldest')!.id, 'pane-a')
  await Bun.sleep(650)
  for (let i = 0; i < 40; i++) syncApprovalHighlight(`approval-idle-${i}`, 0)
  expect(approvalHead('approval-undelivered')?.text).toBe('Undelivered ask.')
  expect(approvalHead('approval-sending')).toBeNull()
  offerApprovalBusy('approval-sending', 0, 'Sending your choice: Run once.')
  expect(approvalHead('approval-sending')).toBeNull()
  offerApprovalAsk('approval-cancelling', 'ask', 'Run this command?')
  expect(approvalHead('approval-cancelling')).toBeNull()
  offerApprovalAsk('approval-idle-oldest', 'ask', 'Idle ask.')
  expect(approvalHead('approval-idle-oldest')?.text).toBe('Idle ask.')
  // Settled send and landed cancel stay locked on return, then join bounded idle cleanup.
  settleApprovalSpoken('approval-sending')
  settleApprovalSpoken('approval-cancelling')
  offerApprovalError('approval-sending', 'Unable to send your choice.')
  offerApprovalAsk('approval-cancelling', 'ask', 'Run this command?')
  expect(approvalHead('approval-sending')).toBeNull()
  expect(approvalHead('approval-cancelling')).toBeNull()
  for (let i = 40; i < 80; i++) syncApprovalHighlight(`approval-idle-${i}`, 0)
  offerApprovalAsk('approval-sending', 'ask', 'Run this command?')
  offerApprovalAsk('approval-cancelling', 'ask', 'Run this command?')
  expect(approvalHead('approval-sending')?.text).toBe('Run this command?')
  expect(approvalHead('approval-cancelling')?.text).toBe('Run this command?')
})

test('a delivered line transfers when its owner leaves, then the next line clears after the hold', async () => {
  offerApprovalBusy('approval-a', 0, 'Sending your choice: Run once.')
  claimApprovalSpoken('approval-a', 'pane-a')
  deliverApprovalSpoken('approval-a', approvalHead('approval-a')!.id, 'pane-a')
  offerApprovalError('approval-a', 'Unable to send your choice.')
  // Owner leaves right after delivery: the remaining pane holds the delivered line, not the failure yet.
  releaseApprovalSpoken('approval-a', 'pane-a')
  expect(claimApprovalSpoken('approval-a', 'pane-b')).toBe('delivered')
  expect(approvalHead('approval-a')?.text).toBe('Sending your choice: Run once.')
  await Bun.sleep(650)
  expect(approvalHead('approval-a')?.text).toBe('Unable to send your choice.')
  expect(claimApprovalSpoken('approval-a', 'pane-b')).toBe('pending')
})

test('only a clamped well expands, and a plan speaks its own words', async () => {
  expect(wellExpandable(null)).toBe(false)
  expect(wellExpandable({ kind: 'command', command: 'bun test' })).toBe(false)
  expect(wellExpandable({ kind: 'command', command: 'a && b && c && d && e && f && g' })).toBe(true)
  expect(wellExpandable({ kind: 'file', path: 'src/app.ts' })).toBe(false)
  expect(wellExpandable({ kind: 'grants', lines: [{ name: 'Network access', target: 'example.com', glyph: 'network' }] })).toBe(false)
  expect(wellExpandable({ kind: 'notes', consent: { kind: 'task', preview: 'Change it' } as never })).toBe(false)
  const diffLines = Array.from({ length: 9 }, (_, i) => ({ kind: 'ctx' as const, text: `line ${i}` }))
  expect(wellExpandable({ kind: 'diff', diff: { path: 'src/app.ts', added: 1, removed: 1, lines: diffLines.slice(0, 8) } })).toBe(false)
  expect(wellExpandable({ kind: 'diff', diff: { path: 'src/app.ts', added: 1, removed: 1, lines: diffLines } })).toBe(true)
  expect(wellExpandable({ kind: 'plan', plan: 'one\ntwo' })).toBe(false)
  expect(wellExpandable({ kind: 'plan', plan: '1\n2\n3\n4\n5\n6\n7' })).toBe(true)
  expect(wellExpandable({ kind: 'text', text: 'one\ntwo' })).toBe(false)
  expect(wellExpandable({ kind: 'text', text: '1\n2\n3\n4\n5\n6\n7\n8\n9' })).toBe(true)
  offerApprovalExpanded('approval-plan', false, true)
  offerApprovalExpanded('approval-plan', true, true)
  expect(approvalHead('approval-plan')?.text).toBe('Showing the full plan.')
  claimApprovalSpoken('approval-plan', 'pane-a')
  deliverApprovalSpoken('approval-plan', approvalHead('approval-plan')!.id, 'pane-a')
  offerApprovalExpanded('approval-plan', false, true)
  await Bun.sleep(650)
  expect(approvalHead('approval-plan')?.text).toBe('Showing less.')
})
