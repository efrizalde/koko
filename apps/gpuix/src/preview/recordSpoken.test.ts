import { describe, expect, test } from 'bun:test'
import { currentRecordAnnouncement, finishRecordAnnouncement, nextSavedCopyAttempt, offerRecordSpoken, recordSpoken, runSavedCopy, savedCopySignature } from './recordSpoken.ts'

function drainRecordAnnouncements() {
  for (let current = currentRecordAnnouncement(); current; current = currentRecordAnnouncement()) {
    expect(finishRecordAnnouncement(current.id)).toBe(true)
  }
}

describe('recordSpoken', () => {
  test('speaks each strip phase without elapsed time', () => {
    expect(recordSpoken({ phase: 'idle' }, null)).toBe('')
    expect(recordSpoken({ phase: 'recording' }, null)).toBe('Recording this tab. Only this tab is captured. Keys in password fields stay hidden.')
    expect(recordSpoken({ phase: 'exporting' }, null)).toBe('Making the video.')
    expect(recordSpoken({ phase: 'ready', result: { path: '/tmp/clip.mp4', posterPath: null, durationMs: 12_000, bytes: 2048, attached: true, notice: 'Recovered from before Koko closed' } }, null))
      .toBe('Recording attached to your draft. 0:12, 2 KB. Recovered from before Koko closed.')
    expect(recordSpoken({ phase: 'ready', result: { path: '/tmp/clip.mp4', posterPath: null, durationMs: 12_000, bytes: 2048, attached: true } }, '/tmp/copy.mp4'))
      .toBe('Saved to /tmp/copy.mp4.')
    expect(recordSpoken({ phase: 'failed', error: 'Nothing was captured' }, null)).toBe('Recording not attached. Nothing was captured.')
  })

  test('queues a transition once across panes and remounts', () => {
    expect(offerRecordSpoken('thread-a', '1:', 'Recording this tab.')).toBe(true)
    expect(offerRecordSpoken('thread-a', '1:', 'Recording this tab.')).toBe(false)
    expect(offerRecordSpoken('thread-b', '1:', 'Recording this tab.')).toBe(true)
    expect(offerRecordSpoken('thread-a', '2:', 'Making the video.')).toBe(true)
    expect(currentRecordAnnouncement()?.line).toBe('Recording this tab.')
    drainRecordAnnouncements()
    expect(offerRecordSpoken('thread-a', '2:', 'Making the video.')).toBe(false)
    expect(currentRecordAnnouncement()).toBeNull()
  })

  test('repeat saved copy to the same target queues again, including from a second pane', () => {
    const thread = 'thread-saved-copy-repeat'
    const firstPane = savedCopySignature(7, '/tmp/copy.mp4', nextSavedCopyAttempt())
    const secondPane = savedCopySignature(7, '/tmp/copy.mp4', nextSavedCopyAttempt())
    const repeat = savedCopySignature(7, '/tmp/copy.mp4', nextSavedCopyAttempt())
    expect(offerRecordSpoken(thread, firstPane, 'Saved to /tmp/copy.mp4.')).toBe(true)
    expect(offerRecordSpoken(thread, firstPane, 'Saved to /tmp/copy.mp4.')).toBe(false)
    drainRecordAnnouncements()
    expect(offerRecordSpoken(thread, secondPane, 'Saved to /tmp/copy.mp4.')).toBe(true)
    drainRecordAnnouncements()
    expect(offerRecordSpoken(thread, repeat, 'Saved to /tmp/copy.mp4.')).toBe(true)
    drainRecordAnnouncements()
  })

  test('returning after a saved copy does not speak the ready line again', () => {
    const thread = 'thread-return-after-save'
    const ready = 'Recording attached to your draft. 0:12, 2 KB.'
    expect(offerRecordSpoken(thread, '5:', ready)).toBe(true)
    drainRecordAnnouncements()
    const saved = savedCopySignature(5, '/tmp/copy.mp4', nextSavedCopyAttempt())
    expect(offerRecordSpoken(thread, saved, 'Saved to /tmp/copy.mp4.')).toBe(true)
    drainRecordAnnouncements()
    // The returning strip has no local saved-copy state, so it offers the
    // ready signature again. It stays claimed and silent.
    expect(offerRecordSpoken(thread, '5:', ready)).toBe(false)
    expect(currentRecordAnnouncement()).toBeNull()
    // A later explicit save to the same target still speaks.
    const repeat = savedCopySignature(5, '/tmp/copy.mp4', nextSavedCopyAttempt())
    expect(offerRecordSpoken(thread, repeat, 'Saved to /tmp/copy.mp4.')).toBe(true)
    drainRecordAnnouncements()
  })

  test('undelivered line survives the offering pane unmounting beside another pane', () => {
    const thread = 'thread-owner-unmount'
    const signature = savedCopySignature(9, '/tmp/copy.mp4', nextSavedCopyAttempt())
    // Pane A offers the saved-copy line, then unmounts before the shell
    // announcer sets it. Pane B offers the same signature and cannot claim
    // it again, but the queued line is still there for delivery.
    expect(offerRecordSpoken(thread, signature, 'Saved to /tmp/copy.mp4.')).toBe(true)
    expect(offerRecordSpoken(thread, signature, 'Saved to /tmp/copy.mp4.')).toBe(false)
    expect(currentRecordAnnouncement()).toMatchObject({ threadId: thread, signature, line: 'Saved to /tmp/copy.mp4.' })
    const queued = currentRecordAnnouncement()!
    expect(finishRecordAnnouncement(queued.id + 1)).toBe(false)
    expect(currentRecordAnnouncement()?.id).toBe(queued.id)
    expect(finishRecordAnnouncement(queued.id)).toBe(true)
    // Returning after delivery does not repeat it.
    expect(offerRecordSpoken(thread, signature, 'Saved to /tmp/copy.mp4.')).toBe(false)
    expect(currentRecordAnnouncement()).toBeNull()
  })

  test('saved-copy failure routes once per attempt and repeats', async () => {
    const failures: unknown[] = []
    const pickerFailure = new Error('Folder picker failed')
    const copyFailure = new Error('Copy failed')
    expect(await runSavedCopy(async () => { throw pickerFailure }, error => failures.push(error))).toBeNull()
    expect(await runSavedCopy(async () => { throw copyFailure }, error => failures.push(error))).toBeNull()
    expect(await runSavedCopy(async () => { throw copyFailure }, error => failures.push(error))).toBeNull()
    expect(failures).toEqual([pickerFailure, copyFailure, copyFailure])
    expect(await runSavedCopy(async () => '/tmp/copy.mp4', error => failures.push(error))).toBe('/tmp/copy.mp4')
    expect(failures).toHaveLength(3)
  })
})
