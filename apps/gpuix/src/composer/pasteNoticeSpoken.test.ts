import { describe, expect, test } from 'bun:test'
import {
  claimPasteSpoken,
  deliverPasteSpoken,
  finishPasteSpoken,
  offerPasteSpoken,
  pasteNoticeSpoken,
  pasteSpokenHead,
  releasePasteSpoken,
} from './pasteNoticeSpoken.ts'

describe('paste notice spoken lines', () => {
  test('each result names the token, never the pasted text', () => {
    expect(pasteNoticeSpoken({ kind: 'attached', token: '@pasted1', bytes: 48 * 1024 })).toBe(
      'Large paste attached as @pasted1, 48 KB. Paste inline, keep the file, or remove it.',
    )
    expect(pasteNoticeSpoken({ kind: 'inline', token: '@pasted1' })).toBe('Pasted text is back inline. @pasted1 removed.')
    expect(pasteNoticeSpoken({ kind: 'kept', token: '@pasted1' })).toBe('Kept @pasted1 as a file.')
    expect(pasteNoticeSpoken({ kind: 'removed', token: '@pasted1' })).toBe('Removed @pasted1.')
    expect(pasteNoticeSpoken({ kind: 'restored' })).toBe('Pasted text is back inline.')
  })
})

describe('paste spoken queue', () => {
  test('a line waits for its own composer and speaks once across two announcers', () => {
    offerPasteSpoken('pane-a', { kind: 'attached', token: '@pasted1', bytes: 4096 })
    expect(pasteSpokenHead('pane-b')).toBeNull()
    const head = pasteSpokenHead('pane-a')!
    expect(claimPasteSpoken(head.id, 'announcer-a')).toBe(true)
    expect(claimPasteSpoken(head.id, 'announcer-b')).toBe(false)
    deliverPasteSpoken(head.id, 'announcer-a')
    finishPasteSpoken(head.id, 'announcer-b')
    expect(pasteSpokenHead('pane-a')?.id).toBe(head.id)
    finishPasteSpoken(head.id, 'announcer-a')
    expect(pasteSpokenHead('pane-a')).toBeNull()
  })

  test('an owner leaving before delivery hands the line to the returning composer', () => {
    offerPasteSpoken('pane-c', { kind: 'kept', token: '@pasted2' })
    const head = pasteSpokenHead('pane-c')!
    expect(claimPasteSpoken(head.id, 'leaving')).toBe(true)
    releasePasteSpoken(head.id, 'leaving')
    expect(pasteSpokenHead('pane-c')?.claimedBy).toBeNull()
    expect(claimPasteSpoken(head.id, 'returning')).toBe(true)
    deliverPasteSpoken(head.id, 'returning')
    releasePasteSpoken(head.id, 'returning')
    expect(pasteSpokenHead('pane-c')).toBeNull()
  })

  test('a repeat of the same line is its own entry and a stale finish drops nothing', () => {
    offerPasteSpoken('pane-d', { kind: 'removed', token: '@pasted1' })
    offerPasteSpoken('pane-d', { kind: 'removed', token: '@pasted1' })
    const first = pasteSpokenHead('pane-d')!
    expect(claimPasteSpoken(first.id, 'announcer')).toBe(true)
    deliverPasteSpoken(first.id, 'announcer')
    finishPasteSpoken(first.id, 'announcer')
    const second = pasteSpokenHead('pane-d')!
    expect(second.id).not.toBe(first.id)
    expect(second.line).toBe(first.line)
    finishPasteSpoken(first.id, 'announcer')
    expect(pasteSpokenHead('pane-d')?.id).toBe(second.id)
    expect(claimPasteSpoken(second.id, 'announcer')).toBe(true)
    deliverPasteSpoken(second.id, 'announcer')
    finishPasteSpoken(second.id, 'announcer')
    expect(pasteSpokenHead('pane-d')).toBeNull()
  })
})
