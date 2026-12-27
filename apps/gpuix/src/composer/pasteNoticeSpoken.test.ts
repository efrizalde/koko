import { describe, expect, test } from 'bun:test'
import {
  claimPasteSpoken,
  deliverPasteSpoken,
  finishPasteSpoken,
  offerPasteSpoken,
  pasteKeepSpoken,
  pasteNoticeSpoken,
  pasteSpokenHead,
  pasteSpokenIdentity,
  pasteUploadSettledSpoken,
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

describe('paste spoken identity', () => {
  test('two panes on the same project draft and free draft stay independent', () => {
    const a = pasteSpokenIdentity({ paneId: 'pane-a', draftKey: 'project:p1', projectId: 'p1' })
    const b = pasteSpokenIdentity({ paneId: 'pane-b', draftKey: 'project:p1', projectId: 'p1' })
    expect(a).not.toBe(b)
    offerPasteSpoken(a, { kind: 'kept', token: '@pasted1' })
    expect(pasteSpokenHead(b)).toBeNull()
    const head = pasteSpokenHead(a)!
    claimPasteSpoken(head.id, 'announcer-a'); deliverPasteSpoken(head.id, 'announcer-a'); finishPasteSpoken(head.id, 'announcer-a')
    expect(pasteSpokenIdentity({ paneId: 'pane-a', draftKey: 'project:free' }))
      .not.toBe(pasteSpokenIdentity({ paneId: 'pane-b', draftKey: 'project:free' }))
  })

  test('a draft machine switch and a thread move keep the same queue', () => {
    // Identity carries no machine: the builder result is the same before and after either switch.
    const draft = pasteSpokenIdentity({ paneId: 'pane-a', draftKey: 'project:p1', projectId: 'p1' })
    offerPasteSpoken(draft, { kind: 'restored' })
    expect(pasteSpokenHead(pasteSpokenIdentity({ paneId: 'pane-a', draftKey: 'project:p1', projectId: 'p1' }))?.line)
      .toBe('Pasted text is back inline.')
    const head = pasteSpokenHead(draft)!
    claimPasteSpoken(head.id, 'announcer'); deliverPasteSpoken(head.id, 'announcer'); finishPasteSpoken(head.id, 'announcer')
    const thread = pasteSpokenIdentity({ paneId: 'pane-a', draftKey: 'thread:t1', threadId: 't1', projectId: 'p1' })
    offerPasteSpoken(thread, { kind: 'restored' })
    expect(pasteSpokenHead(pasteSpokenIdentity({ paneId: 'pane-a', draftKey: 'thread:t1', threadId: 't1', projectId: 'p1' }))).not.toBeNull()
    const moved = pasteSpokenHead(thread)!
    claimPasteSpoken(moved.id, 'announcer'); deliverPasteSpoken(moved.id, 'announcer'); finishPasteSpoken(moved.id, 'announcer')
  })
})

describe('keep during upload', () => {
  test('keep then fail speaks restored, never kept; keep then succeed speaks kept', () => {
    expect(pasteKeepSpoken(true, '@pasted1')).toBeNull()
    expect(pasteUploadSettledSpoken({ ok: false, cancelled: false, kept: true, token: '@pasted1', bytes: 4096 }))
      .toEqual({ kind: 'restored' })
    expect(pasteKeepSpoken(true, '@pasted1')).toBeNull()
    expect(pasteUploadSettledSpoken({ ok: true, cancelled: false, kept: true, token: '@pasted1', bytes: 4096 }))
      .toEqual({ kind: 'kept', token: '@pasted1' })
  })

  test('attached waits for the upload, and a cancelled paste speaks nothing more', () => {
    expect(pasteUploadSettledSpoken({ ok: true, cancelled: false, kept: false, token: '@pasted1', bytes: 4096 }))
      .toEqual({ kind: 'attached', token: '@pasted1', bytes: 4096 })
    expect(pasteUploadSettledSpoken({ ok: true, cancelled: true, kept: false, token: '@pasted1', bytes: 4096 })).toBeNull()
    expect(pasteUploadSettledSpoken({ ok: false, cancelled: true, kept: false, token: '@pasted1', bytes: 4096 })).toBeNull()
    expect(pasteKeepSpoken(false, '@pasted1')).toEqual({ kind: 'kept', token: '@pasted1' })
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
