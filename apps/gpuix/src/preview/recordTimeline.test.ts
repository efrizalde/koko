import { describe, expect, test } from 'bun:test'
import {
  activityTimes, concatList, exportArgs, exportSize, formatBytes, formatDuration, keyLabel, keepRanges,
  outputFrames, posterFrame, recordEvent, recordSettings, secretField, type RecordFrame,
} from './recordTimeline.ts'

const frame = (t: number, file = `frame-${t}.png`): RecordFrame => ({ t, file, width: 1280, height: 800 })

describe('recordSettings', () => {
  test('defaults and clamps unknown values', () => {
    expect(recordSettings(null)).toEqual({ fps: 15, cursor: true, rings: true, keys: false })
    expect(recordSettings({ fps: 30, cursor: false })).toEqual({ fps: 30, cursor: false, rings: true, keys: false })
    expect(recordSettings({ fps: 24 })).toEqual({ fps: 15, cursor: true, rings: true, keys: false })
    // Key-press overlays are opt-in: only an explicit true turns them on.
    expect(recordSettings({ keys: true }).keys).toBe(true)
    expect(recordSettings({ keys: 'yes' }).keys).toBe(false)
  })
})

describe('recordEvent', () => {
  test('accepts bounded events and drops the rest', () => {
    expect(recordEvent({ t: 10, kind: 'click', x: 5, y: 6, button: 0 })).toEqual({ t: 10, kind: 'click', x: 5, y: 6, button: 0 })
    expect(recordEvent({ t: 10, kind: 'key', label: 'Enter', masked: false })).toEqual({ t: 10, kind: 'key', label: 'Enter', masked: false })
    expect(recordEvent({ t: 10, kind: 'key', label: 'hunter2', masked: true })).toEqual({ t: 10, kind: 'key', label: '', masked: true })
    expect(recordEvent({ t: -1, kind: 'move', x: 0, y: 0 })).toBeNull()
    expect(recordEvent({ t: 10, kind: 'move', x: 'a', y: 0 })).toBeNull()
    expect(recordEvent({ t: 10, kind: 'teleport' })).toBeNull()
    expect(recordEvent(null)).toBeNull()
  })
})

describe('secretField', () => {
  const facts = (patch: Partial<Parameters<typeof secretField>[0]>) => ({ type: 'text', autocomplete: '', name: '', id: '', editable: true, ...patch })
  test('password, payment, and named-secret fields are masked', () => {
    expect(secretField(facts({ type: 'password' }))).toBe(true)
    expect(secretField(facts({ autocomplete: 'cc-number' }))).toBe(true)
    expect(secretField(facts({ autocomplete: 'section-blue one-time-code' }))).toBe(true)
    expect(secretField(facts({ name: 'api_token' }))).toBe(true)
    expect(secretField(facts({ id: 'user-password' }))).toBe(true)
  })
  test('ordinary fields are not', () => {
    expect(secretField(facts({ name: 'search', autocomplete: 'off' }))).toBe(false)
    expect(secretField(facts({ type: 'email', autocomplete: 'email' }))).toBe(false)
    expect(secretField(facts({ type: 'textarea', name: 'comment' }))).toBe(false)
  })
})

describe('keyLabel', () => {
  test('names keys and chords, drops bare modifiers', () => {
    expect(keyLabel('Enter', {}, true)).toBe('Enter')
    expect(keyLabel('k', { meta: true }, true)).toBe('⌘K')
    expect(keyLabel('k', { ctrl: true, shift: true }, false)).toBe('Ctrl+Shift+K')
    expect(keyLabel('Shift', { shift: true }, true)).toBe('')
    expect(keyLabel(' ', {}, false)).toBe('Space')
    expect(keyLabel('a', { shift: true }, true)).toBe('⇧A')
  })
})

describe('keepRanges', () => {
  test('cuts dead air, keeps context around action', () => {
    const ranges = keepRanges(20_000, [1000, 1500, 12_000])
    expect(ranges).toEqual([{ from: 700, to: 1900 }, { from: 11_700, to: 12_600 }])
  })
  test('no activity keeps the whole recording', () => {
    expect(keepRanges(5000, [])).toEqual([{ from: 0, to: 5000 }])
  })
  test('continuous activity is one range', () => {
    expect(keepRanges(4000, [500, 1200, 2000, 3000])).toEqual([{ from: 200, to: 3600 }])
  })
})

describe('outputFrames', () => {
  test('intersects frames with keep ranges', () => {
    const frames = [frame(0), frame(1000), frame(5000), frame(9000)]
    const out = outputFrames(frames, 10_000, [{ from: 0, to: 2000 }, { from: 8500, to: 10_000 }])
    expect(out).toEqual([
      { file: 'frame-0.png', seconds: 1 },
      { file: 'frame-1000.png', seconds: 1 },
      { file: 'frame-5000.png', seconds: 0.5 },
      { file: 'frame-9000.png', seconds: 1 },
    ])
  })
  test('a frame spanning a cut keeps both sides', () => {
    const out = outputFrames([frame(0)], 10_000, [{ from: 0, to: 1000 }, { from: 9000, to: 10_000 }])
    expect(out).toEqual([{ file: 'frame-0.png', seconds: 2 }])
  })
})

describe('export pieces', () => {
  test('concat list repeats the last file', () => {
    expect(concatList([{ file: '/tmp/a.png', seconds: 1.5 }, { file: "/tmp/b's.png", seconds: 2 }])).toBe(
      "file '/tmp/a.png'\nduration 1.500\nfile '/tmp/b'\\''s.png'\nduration 2.000\nfile '/tmp/b'\\''s.png'\n",
    )
  })
  test('export is 30 fps H.264 faststart', () => {
    const args = exportArgs('/tmp/list.txt', '/tmp/out.mp4', { width: 1280, height: 800 })
    expect(args).toContain('libx264')
    expect(args.join(' ')).toContain('fps=30')
    expect(args.join(' ')).toContain('+faststart')
    expect(args[args.length - 1]).toBe('/tmp/out.mp4')
  })
  test('sizes are even and capped', () => {
    expect(exportSize(1281, 801)).toEqual({ width: 1280, height: 800 })
    expect(exportSize(3840, 2160)).toEqual({ width: 1920, height: 1080 })
  })
  test('poster is the first frame at the first action', () => {
    const frames = [frame(0), frame(1000), frame(2000)]
    expect(posterFrame(frames, [1500])?.t).toBe(2000)
    expect(posterFrame(frames, [])?.t).toBe(0)
    expect(posterFrame([], [1])).toBeNull()
  })
  test('activity ignores bare moves', () => {
    const times = activityTimes(
      [{ t: 100, kind: 'move', x: 0, y: 0 }, { t: 200, kind: 'click', x: 0, y: 0, button: 0 }],
      [frame(300)],
    )
    expect(times).toEqual([200, 300])
  })
  test('durations read as m:ss', () => {
    expect(formatDuration(0)).toBe('0:00')
    expect(formatDuration(65_000)).toBe('1:05')
    expect(formatDuration(600_000)).toBe('10:00')
  })
})

describe('formatBytes', () => {
  test('a size just under the next unit promotes instead of reading 1024 of it', () => {
    expect(formatBytes(512)).toBe('512 B')
    expect(formatBytes(1023 * 1024)).toBe('1023 KB')
    expect(formatBytes(1024 * 1024 - 1)).toBe('1.0 MB')
    expect(formatBytes(1024 * 1024 * 1024 - 1)).toBe('1.0 GB')
  })
})
