import { describe, expect, test } from 'bun:test'
import { claimRecordSpoken, recordSpoken } from './recordSpoken.ts'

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
})
