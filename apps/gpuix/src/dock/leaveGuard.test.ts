// The leave decision (#296) for file switch, tab close, and thread switch, and the one-notice wording:
// a failed save and an external change for the same file never stack.
import { describe, expect, test } from 'bun:test'
import { bulkSavePrimary, fileLeaveBlocked, leaveDecision, leaveNotice, registerFileLeaveGuard, registerThreadLeaveGuard, threadLeaveBlocked, type LeaveBufferState } from './leaveGuard.ts'

const buffer = (patch: Partial<LeaveBufferState> = {}): LeaveBufferState =>
  ({ dirty: true, saving: false, conflict: null, error: null, ...patch })

describe('leave decision', () => {
  test('a clean or missing buffer never blocks', () => {
    expect(leaveDecision(undefined, true)).toBe('allow')
    expect(leaveDecision(buffer({ dirty: false, error: new Error('disk full') }), true)).toBe('allow')
  })

  test('a failed save blocks leaving, with or without autosave', () => {
    const failed = buffer({ error: new Error('permission denied') })
    expect(leaveDecision(failed, true)).toBe('block-failed')
    expect(leaveDecision(failed, false)).toBe('block-failed')
  })

  test('a conflict blocks leaving and is never flushed over the disk change', () => {
    const conflicted = buffer({ conflict: { content: 'theirs', version: 'v2' } })
    expect(leaveDecision(conflicted, true)).toBe('block-conflict')
    expect(leaveDecision(conflicted, false)).toBe('block-conflict')
    // Conflict wins over a recorded failure: one notice offers Overwrite and Reload.
    expect(leaveDecision(buffer({ conflict: { content: 'theirs', version: 'v2' }, error: new Error('disk full') }), true)).toBe('block-conflict')
  })

  test('a file the checkout deleted blocks leaving like a conflict, never flushed (#591)', () => {
    const gone = buffer({ gone: true })
    expect(leaveDecision(gone, true)).toBe('block-conflict')
    expect(leaveDecision(gone, false)).toBe('block-conflict')
    const notice = leaveNotice(gone, 'app.ts')
    expect(notice.title).toBe('app.ts was deleted on disk')
    expect(notice.discard).toBe('Reload')
  })

  test('pending edits flush first only while autosave is on; manual drafts stay with their dot', () => {
    expect(leaveDecision(buffer(), true)).toBe('flush')
    expect(leaveDecision(buffer(), false)).toBe('allow')
  })
})

describe('leave notice', () => {
  test('a failed save names the file and offers Save retry plus an explicit discard', () => {
    const notice = leaveNotice(buffer({ error: new Error('disk full') }), 'notes.md')
    expect(notice.title).toBe('Failed to save notes.md')
    expect(notice.primary).toBe('Save')
    expect(notice.discard).toBe("Don't save")
  })

  test('a conflict offers Overwrite and Reload as distinct actions', () => {
    const notice = leaveNotice(buffer({ conflict: { content: 'theirs', version: 'v2' } }), 'notes.md')
    expect(notice.title).toBe('notes.md changed on disk')
    expect(notice.primary).toBe('Overwrite')
    expect(notice.discard).toBe('Reload')
  })

  test('a refused save plus an external change is one notice, not two', () => {
    const notice = leaveNotice(buffer({ conflict: { content: 'theirs', version: 'v2' }, error: new Error('disk full') }), 'notes.md')
    expect(notice.title).toBe('Failed to save notes.md')
    expect(notice.detail).toContain('also changed on disk')
    expect(notice.primary).toBe('Overwrite')
    expect(notice.discard).toBe('Reload')
  })
})

describe('thread leave guard registry', () => {
  test('no guard, no block; a registered guard decides and owns proceed', () => {
    expect(threadLeaveBlocked(null, () => {})).toBe(false)
    const seen: string[] = []
    registerThreadLeaveGuard((from, proceed) => { seen.push(from); if (from === 't1') { proceed(); return true } return false })
    let proceeded = 0
    expect(threadLeaveBlocked('t2', () => proceeded++)).toBe(false)
    expect(threadLeaveBlocked('t1', () => proceeded++)).toBe(true)
    expect(seen).toEqual(['t2', 't1'])
    expect(proceeded).toBe(1)
  })
})

describe('file leave guard registry', () => {
  test('no key, no block; a registered guard decides and owns proceed', () => {
    expect(fileLeaveBlocked(null, () => {})).toBe(false)
    const seen: string[] = []
    registerFileLeaveGuard((key, proceed) => { seen.push(key); if (key === 'k1') { proceed(); return true } return false })
    let proceeded = 0
    expect(fileLeaveBlocked('k2', () => proceeded++)).toBe(false)
    expect(fileLeaveBlocked('k1', () => proceeded++)).toBe(true)
    expect(seen).toEqual(['k2', 'k1'])
    expect(proceeded).toBe(1)
  })
})

describe('bulk close primary', () => {
  test('plain drafts save, conflicted drafts are only written by a named Overwrite', () => {
    expect(bulkSavePrimary([{ conflict: null }])).toBe('Save')
    expect(bulkSavePrimary([{ conflict: { content: 'theirs' } }])).toBe('Overwrite')
    expect(bulkSavePrimary([{ conflict: null }, { conflict: { content: 'theirs' } }])).toBe('Save and overwrite')
  })

  test('a deleted file has no save to offer, and never hides the others', () => {
    expect(bulkSavePrimary([{ conflict: null, gone: true }])).toBeNull()
    expect(bulkSavePrimary([{ conflict: null, gone: true }, { conflict: null }])).toBe('Save')
    expect(bulkSavePrimary([{ conflict: { content: 'theirs' }, gone: true }, { conflict: { content: 'theirs' } }])).toBe('Overwrite')
    expect(bulkSavePrimary([])).toBeNull()
  })
})
