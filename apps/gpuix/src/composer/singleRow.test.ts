// Single-row started-chat composer (#292): when the footer may stand down.
// The wiring (line measurement, footer mount, model picker pin) lives in
// `Composer.tsx`.
import { describe, expect, test } from 'bun:test'
import { composerSingleRow, type SingleRowState } from './singleRow.ts'

const resting: SingleRowState = {
  started: true,
  launch: false,
  chatOnly: false,
  legacy: false,
  lines: 1,
  hasNewline: false,
  attachments: false,
  quotes: false,
  notices: false,
  message: false,
  editingQueued: false,
  stashOpen: false,
  secretCaught: false,
  elevatedMode: false,
  footerPinned: false,
}

describe('composerSingleRow', () => {
  test('a started chat with a one-line draft is single-row', () => {
    expect(composerSingleRow(resting)).toBe(true)
  })

  test('a new chat, a launch, a Pal chat and the legacy shape keep the footer', () => {
    expect(composerSingleRow({ ...resting, started: false })).toBe(false)
    expect(composerSingleRow({ ...resting, launch: true })).toBe(false)
    expect(composerSingleRow({ ...resting, chatOnly: true })).toBe(false)
    expect(composerSingleRow({ ...resting, legacy: true })).toBe(false)
  })

  test('a grown draft expands, by wrap or by newline', () => {
    expect(composerSingleRow({ ...resting, lines: 2 })).toBe(false)
    expect(composerSingleRow({ ...resting, hasNewline: true })).toBe(false)
  })

  test('anything held above or under the editor keeps the footer', () => {
    for (const key of ['attachments', 'quotes', 'notices', 'message', 'editingQueued', 'stashOpen', 'secretCaught'] as const) {
      expect(composerSingleRow({ ...resting, [key]: true })).toBe(false)
    }
  })

  test('an elevated mode and a pinned footer stay visible', () => {
    expect(composerSingleRow({ ...resting, elevatedMode: true })).toBe(false)
    expect(composerSingleRow({ ...resting, footerPinned: true })).toBe(false)
  })
})
