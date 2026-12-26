import { describe, expect, test } from 'bun:test'
import { claimRecordSpoken, nextSavedCopyAttempt, recordSpoken, runSavedCopy, savedCopySignature } from './recordSpoken.ts'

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

  test('claims a transition once across panes and remounts', () => {
    expect(claimRecordSpoken('thread-a', '1:')).toBe(true)
    expect(claimRecordSpoken('thread-a', '1:')).toBe(false)
    expect(claimRecordSpoken('thread-b', '1:')).toBe(true)
    expect(claimRecordSpoken('thread-a', '2:')).toBe(true)
    expect(claimRecordSpoken('thread-a', '2:/tmp/copy.mp4')).toBe(true)
  })

  test('repeat saved copy to the same target claims again, including from a second pane', () => {
    const thread = 'thread-saved-copy-repeat'
    const firstPane = savedCopySignature(7, '/tmp/copy.mp4', nextSavedCopyAttempt())
    const secondPane = savedCopySignature(7, '/tmp/copy.mp4', nextSavedCopyAttempt())
    const repeat = savedCopySignature(7, '/tmp/copy.mp4', nextSavedCopyAttempt())
    expect(claimRecordSpoken(thread, firstPane)).toBe(true)
    expect(claimRecordSpoken(thread, firstPane)).toBe(false)
    expect(claimRecordSpoken(thread, secondPane)).toBe(true)
    expect(claimRecordSpoken(thread, repeat)).toBe(true)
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
