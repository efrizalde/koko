// Escape in the composer (#735): the claim order. A press that dismisses
// something never also stops the turn; the next press, with the claim gone,
// does. The wiring (focus, handlers, the stop call) lives in `Composer.tsx`.
import { describe, expect, test } from 'bun:test'
import { composerEscapeAction, type ComposerEscapeState } from './escapeStop.ts'

const idle: ComposerEscapeState = {
  composing: false,
  secretCaught: false,
  secretNameOpen: false,
  secretStoring: false,
  editingQueued: false,
  completionOpen: false,
  stashOpen: false,
  selectionActive: false,
  findOpen: false,
  blocked: false,
  running: false,
  starting: false,
  hasStop: true,
  readOnly: false,
  stopping: false,
}
const running: ComposerEscapeState = { ...idle, running: true }

describe('composerEscapeAction', () => {
  test('an unclaimed Escape stops the running turn, empty composer or draft alike', () => {
    expect(composerEscapeAction(running)).toBe('stop')
  })

  test('with no turn running, an unclaimed Escape does nothing', () => {
    expect(composerEscapeAction(idle)).toBe('none')
  })

  test('a send still unanswered has no turn to stop yet', () => {
    expect(composerEscapeAction({ ...running, starting: true })).toBe('none')
  })

  test('a composer without a stop, or read-only, never stops', () => {
    expect(composerEscapeAction({ ...running, hasStop: false })).toBe('none')
    expect(composerEscapeAction({ ...running, readOnly: true })).toBe('none')
  })

  test('each composer claim is taken before the stop, one per press', () => {
    expect(composerEscapeAction({ ...running, secretCaught: true })).toBe('keep-secret')
    expect(composerEscapeAction({ ...running, editingQueued: true })).toBe('cancel-queued-edit')
    expect(composerEscapeAction({ ...running, completionOpen: true })).toBe('dismiss-completion')
    expect(composerEscapeAction({ ...running, stashOpen: true })).toBe('close-stash')
  })

  test('secret Escape follows the phase, including a pending store started outside the name field', () => {
    // Detection keeps the key as text. Opening the name form changes the same
    // press to a cancel back to detection. Pressing Store from the button,
    // picker, or editor then makes Escape a consumed no-op until the store
    // settles; a failure leaves the name form open, so the next press cancels.
    expect(composerEscapeAction({ ...running, secretCaught: true })).toBe('keep-secret')
    expect(composerEscapeAction({ ...running, secretCaught: true, secretNameOpen: true })).toBe('cancel-secret-name')
    expect(composerEscapeAction({ ...running, secretCaught: true, secretNameOpen: true, secretStoring: true, completionOpen: true })).toBe('secret-storing')
    expect(composerEscapeAction({ ...running, secretCaught: true, secretNameOpen: true })).toBe('cancel-secret-name')
  })

  test('a picker or menu open takes the press: no stop until it is closed', () => {
    // The open picker closes on this press through its own handler; the
    // composer stands down, and the next press (picker gone) stops.
    expect(composerEscapeAction({ ...running, blocked: true })).toBe('none')
    expect(composerEscapeAction(running)).toBe('stop')
  })

  test('a thread selection clears first, then the next press stops', () => {
    expect(composerEscapeAction({ ...running, selectionActive: true })).toBe('clear-selection')
    expect(composerEscapeAction(running)).toBe('stop')
  })

  test('the find bar and its highlight close first, then the next press stops', () => {
    expect(composerEscapeAction({ ...running, findOpen: true })).toBe('close-find')
    expect(composerEscapeAction(running)).toBe('stop')
  })

  test('claims stack in order: menu, selection, find, stop', () => {
    const all = { ...running, completionOpen: true, selectionActive: true, findOpen: true }
    expect(composerEscapeAction(all)).toBe('dismiss-completion')
    expect(composerEscapeAction({ ...all, completionOpen: false })).toBe('clear-selection')
    expect(composerEscapeAction({ ...all, completionOpen: false, selectionActive: false })).toBe('close-find')
    expect(composerEscapeAction({ ...all, completionOpen: false, selectionActive: false, findOpen: false })).toBe('stop')
  })

  test('claims still dismiss with no turn running', () => {
    expect(composerEscapeAction({ ...idle, completionOpen: true })).toBe('dismiss-completion')
    expect(composerEscapeAction({ ...idle, selectionActive: true })).toBe('clear-selection')
    expect(composerEscapeAction({ ...idle, findOpen: true })).toBe('close-find')
  })

  test('while a stop is pending, Escape sends no second interrupt', () => {
    // Claims still dismiss first; only the stop itself is already taken.
    expect(composerEscapeAction({ ...running, stopping: true, selectionActive: true })).toBe('clear-selection')
    expect(composerEscapeAction({ ...running, stopping: true, findOpen: true })).toBe('close-find')
    expect(composerEscapeAction({ ...running, stopping: true })).toBe('stopping')
    // An open picker still owns its Escape while stopping.
    expect(composerEscapeAction({ ...running, stopping: true, blocked: true })).toBe('none')
  })

  test('IME composition keeps its Escape', () => {
    expect(composerEscapeAction({ ...running, composing: true, completionOpen: true })).toBe('none')
  })
})
