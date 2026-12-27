import { describe, expect, test } from 'bun:test'
import {
  claimPasteSpoken,
  deliverPasteSpoken,
  finishPasteSpoken,
  mountPasteSpoken,
  offerPasteSpoken,
  pasteKeepSpoken,
  pasteNoticeSpoken,
  pasteSpokenHead,
  pasteSpokenIdentity,
  pasteUploadSettledSpoken,
  rekeyPasteSpoken,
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
  const drain = (identity: string, owner: string) => {
    const head = pasteSpokenHead(identity)!
    expect(claimPasteSpoken(head.id, owner)).toBe(true)
    deliverPasteSpoken(head.id, owner)
    finishPasteSpoken(head.id, owner)
    return head
  }

  test('two panes on the same project draft and free draft stay independent, a draft machine switch follows', () => {
    const a = pasteSpokenIdentity({ paneId: 'pane-a', draftKey: 'project:p1', machineId: 'machine-1' })
    const b = pasteSpokenIdentity({ paneId: 'pane-b', draftKey: 'project:p1', machineId: 'machine-1' })
    expect(a).not.toBe(b)
    expect(pasteSpokenIdentity({ paneId: 'pane-a', draftKey: 'project:p1', machineId: 'machine-2' })).toBe(a)
    offerPasteSpoken(a, { kind: 'kept', token: '@pasted1' })
    expect(pasteSpokenHead(b)).toBeNull()
    drain(a, 'announcer-a')
    expect(pasteSpokenIdentity({ paneId: 'pane-a', draftKey: 'project:free' }))
      .not.toBe(pasteSpokenIdentity({ paneId: 'pane-b', draftKey: 'project:free' }))
  })

  test('the same thread in two panes shares one claim when the owner leaves', () => {
    const a = pasteSpokenIdentity({ paneId: 'pane-a', draftKey: 'thread:t1', threadId: 't1', machineId: 'machine-1' })
    const b = pasteSpokenIdentity({ paneId: 'pane-b', draftKey: 'thread:t1', threadId: 't1', machineId: 'machine-1' })
    expect(b).toBe(a)
    const leaveA = mountPasteSpoken('announcer-a', a)
    const leaveB = mountPasteSpoken('announcer-b', b)
    offerPasteSpoken(a, { kind: 'kept', token: '@pasted1' })
    const head = pasteSpokenHead(b)!
    expect(claimPasteSpoken(head.id, 'announcer-a')).toBe(true)
    expect(claimPasteSpoken(head.id, 'announcer-b')).toBe(false)
    releasePasteSpoken(head.id, 'announcer-a')
    leaveA()
    expect(claimPasteSpoken(head.id, 'announcer-b')).toBe(true)
    deliverPasteSpoken(head.id, 'announcer-b')
    finishPasteSpoken(head.id, 'announcer-b')
    leaveB()
  })

  test('identical thread ids on two machines stay independent while both are mounted', () => {
    const one = pasteSpokenIdentity({ paneId: 'pane-a', draftKey: 'thread:t2', threadId: 't2', machineId: 'machine-1' })
    const two = pasteSpokenIdentity({ paneId: 'pane-a', draftKey: 'thread:t2', threadId: 't2', machineId: 'machine-2' })
    expect(two).not.toBe(one)
    const leaveOne = mountPasteSpoken('announcer-1', one)
    offerPasteSpoken(one, { kind: 'restored' })
    const leaveTwo = mountPasteSpoken('announcer-2', two)
    expect(pasteSpokenHead(two)).toBeNull()
    expect(pasteSpokenHead(one)?.line).toBe('Pasted text is back inline.')
    drain(one, 'announcer-1')
    leaveOne(); leaveTwo()
  })

  test('a moved thread queued line speaks once on return under the new machine', () => {
    const before = pasteSpokenIdentity({ paneId: 'pane-a', draftKey: 'thread:t3', threadId: 't3', machineId: 'machine-1' })
    const after = pasteSpokenIdentity({ paneId: 'pane-b', draftKey: 'thread:t3', threadId: 't3', machineId: 'machine-2' })
    const leaveBefore = mountPasteSpoken('announcer-before', before)
    offerPasteSpoken(before, { kind: 'kept', token: '@pasted1' })
    const head = pasteSpokenHead(before)!
    expect(claimPasteSpoken(head.id, 'announcer-before')).toBe(true)
    releasePasteSpoken(head.id, 'announcer-before')
    leaveBefore()
    const leaveAfter = mountPasteSpoken('announcer-after', after)
    expect(pasteSpokenHead(before)).toBeNull()
    expect(drain(after, 'announcer-after').id).toBe(head.id)
    leaveAfter()
    const leaveReturn = mountPasteSpoken('announcer-return', after)
    expect(pasteSpokenHead(after)).toBeNull()
    leaveReturn()
  })

  test('a confirmed move rekeys to the continued thread and drops delivered lines', () => {
    const before = pasteSpokenIdentity({ paneId: 'pane-a', draftKey: 'thread:t4', threadId: 't4', machineId: 'machine-1' })
    const after = pasteSpokenIdentity({ paneId: 'pane-a', draftKey: 'thread:t5', threadId: 't5', machineId: 'machine-2' })
    offerPasteSpoken(before, { kind: 'attached', token: '@pasted1', bytes: 4096 })
    offerPasteSpoken(before, { kind: 'kept', token: '@pasted1' })
    const delivered = pasteSpokenHead(before)!
    expect(claimPasteSpoken(delivered.id, 'announcer-before')).toBe(true)
    deliverPasteSpoken(delivered.id, 'announcer-before')
    rekeyPasteSpoken(before, after)
    expect(pasteSpokenHead(before)).toBeNull()
    expect(pasteSpokenHead(after)?.line).toBe('Kept @pasted1 as a file.')
    drain(after, 'announcer-after')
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
