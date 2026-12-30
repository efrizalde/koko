// The pure half of preview recording: what counts as a secret field, how a
// recorded timeline is trimmed for export, and the exact encoder command.
// `recorder.ts` owns the live session; everything here is testable without a
// page, a daemon, or ffmpeg.

export interface RecordSettings {
  /** Snapshot rate while recording. Export is always 30 fps. */
  fps: 10 | 15 | 30
  /** Drawn cursor that eases to the pointer. */
  cursor: boolean
  /** Click rings where the pointer presses. */
  rings: boolean
  /** Key chips for presses, opt-in and off by default. Secret fields never name their keys. */
  keys: boolean
}

export const DEFAULT_RECORD_SETTINGS: RecordSettings = { fps: 15, cursor: true, rings: true, keys: false }

export function recordSettings(value: unknown): RecordSettings {
  const raw = (value && typeof value === 'object' ? value : {}) as Partial<RecordSettings>
  return {
    fps: raw.fps === 10 || raw.fps === 30 ? raw.fps : 15,
    cursor: raw.cursor !== false,
    rings: raw.rings !== false,
    keys: raw.keys === true,
  }
}

/** One input the page reported while recording. `t` is ms since recording started. */
export type RecordEvent =
  | { t: number; kind: 'move'; x: number; y: number }
  | { t: number; kind: 'down' | 'up'; x: number; y: number; button: number }
  | { t: number; kind: 'click'; x: number; y: number; button: number }
  | { t: number; kind: 'wheel'; x: number; y: number; dy: number }
  | { t: number; kind: 'scroll'; x: number; y: number }
  | { t: number; kind: 'key'; label: string; masked: boolean }
  | { t: number; kind: 'navigate'; path: string }
  | { t: number; kind: 'resize'; width: number; height: number }

/** A frame kept on disk: it covers the timeline from `t` until the next frame. */
export interface RecordFrame { t: number; file: string; width: number; height: number }

const finite = (value: unknown): value is number => typeof value === 'number' && Number.isFinite(value)
const clampCoord = (value: number) => Math.max(-4096, Math.min(16384, Math.round(value * 10) / 10))

/** A page-reported event, bounded and typed, or null. The page is untrusted data:
 *  numbers are clamped, labels capped, and a key event without a label is dropped. */
export function recordEvent(value: unknown): RecordEvent | null {
  if (!value || typeof value !== 'object') return null
  const raw = value as Record<string, unknown>
  if (!finite(raw.t) || raw.t < 0 || raw.t > 3_600_000) return null
  const t = Math.round(raw.t)
  switch (raw.kind) {
    case 'move':
    case 'scroll':
      return finite(raw.x) && finite(raw.y) ? { t, kind: raw.kind, x: clampCoord(raw.x), y: clampCoord(raw.y) } : null
    case 'down':
    case 'up':
    case 'click':
      return finite(raw.x) && finite(raw.y) ? { t, kind: raw.kind, x: clampCoord(raw.x), y: clampCoord(raw.y), button: finite(raw.button) ? Math.max(0, Math.min(4, Math.round(raw.button))) : 0 } : null
    case 'wheel':
      return finite(raw.x) && finite(raw.y) && finite(raw.dy) ? { t, kind: 'wheel', x: clampCoord(raw.x), y: clampCoord(raw.y), dy: clampCoord(raw.dy) } : null
    case 'key': {
      if (raw.masked === true) return { t, kind: 'key', label: '', masked: true }
      const label = typeof raw.label === 'string' ? raw.label.slice(0, 24) : ''
      return label ? { t, kind: 'key', label, masked: false } : null
    }
    case 'navigate':
      return typeof raw.path === 'string' ? { t, kind: 'navigate', path: raw.path.slice(0, 200) } : null
    case 'resize':
      return finite(raw.width) && finite(raw.height) ? { t, kind: 'resize', width: clampCoord(raw.width), height: clampCoord(raw.height) } : null
    default:
      return null
  }
}

/** What the page script reports about a key event's target. */
export interface FieldFacts {
  /** `input` type, lowercased, or the tag name for other editables. */
  type: string
  autocomplete: string
  name: string
  id: string
  editable: boolean
}

const SECRET_AUTOCOMPLETE = new Set([
  'current-password', 'new-password', 'one-time-code',
  'cc-number', 'cc-csc', 'cc-exp', 'cc-exp-month', 'cc-exp-year',
])
const SECRET_NAME = /pass(word|code)?|secret|token|otp|one[-_ ]?time|cvv|cvc|pin\b|api[-_ ]?key/i

/** Whether typed keys in this field must never be named in a recording.
 *  Password fields always; payment and one-time-code autocomplete tokens;
 *  names that say password, secret, token, or a card code. When in doubt the
 *  field is secret: a masked chip costs a label, a leaked key costs trust. */
export function secretField(facts: FieldFacts): boolean {
  if (facts.type === 'password') return true
  const tokens = facts.autocomplete.toLowerCase().split(/\s+/).filter(Boolean)
  if (tokens.some(token => SECRET_AUTOCOMPLETE.has(token))) return true
  return SECRET_NAME.test(facts.name) || SECRET_NAME.test(facts.id)
}

/** The chip label for one key press, or '' when the press names nothing worth
 *  showing (a bare modifier, a masked secret). Chords keep their modifiers. */
export function keyLabel(key: string, mods: { meta?: boolean; ctrl?: boolean; alt?: boolean; shift?: boolean }, mac: boolean): string {
  if (['Meta', 'Control', 'Alt', 'Shift', 'CapsLock', 'Dead'].includes(key)) return ''
  const named: Record<string, string> = {
    ' ': 'Space', Enter: 'Enter', Escape: 'Esc', Backspace: '⌫', Delete: 'Del', Tab: 'Tab',
    ArrowUp: '↑', ArrowDown: '↓', ArrowLeft: '←', ArrowRight: '→',
    Home: 'Home', End: 'End', PageUp: 'PgUp', PageDown: 'PgDn',
  }
  const base = named[key] ?? (key.length === 1 ? key : key.slice(0, 12))
  const parts: string[] = []
  if (mods.meta) parts.push(mac ? '⌘' : 'Win')
  if (mods.ctrl) parts.push(mac ? '⌃' : 'Ctrl')
  if (mods.alt) parts.push(mac ? '⌥' : 'Alt')
  if (mods.shift && (base.length > 1 || /[a-z]/i.test(base))) parts.push(mac ? '⇧' : 'Shift')
  return [...parts, base.length === 1 && /[a-z]/i.test(base) ? base.toUpperCase() : base].join(mac ? '' : '+')
}

/** Activity the export keeps at full speed: presses, keys, wheels, scrolls,
 *  navigations, and moments the picture itself changed. Pointer moves alone
 *  are not activity; a moving cursor already changes the picture. */
export function activityTimes(events: readonly RecordEvent[], frames: readonly RecordFrame[]): number[] {
  const times = new Set<number>()
  for (const event of events) if (event.kind !== 'move') times.add(event.t)
  for (const frame of frames) times.add(frame.t)
  return [...times].sort((a, b) => a - b)
}

export interface KeepRange { from: number; to: number }

/** The stretches of the recording the export keeps. Dead air (no activity for
 *  over `gapMs`) is cut to `keepMs` of context around the action; the head
 *  before the first action keeps `leadMs`, the tail after the last keeps
 *  `tailMs`. A recording with no activity at all is kept whole. */
export function keepRanges(durationMs: number, activity: readonly number[], opts: { gapMs?: number; keepMs?: number; leadMs?: number; tailMs?: number } = {}): KeepRange[] {
  const gapMs = opts.gapMs ?? 2000, keepMs = opts.keepMs ?? 400, leadMs = opts.leadMs ?? 300, tailMs = opts.tailMs ?? 600
  if (durationMs <= 0) return []
  const points = activity.filter(t => t >= 0 && t <= durationMs)
  if (!points.length) return [{ from: 0, to: durationMs }]
  const ranges: KeepRange[] = []
  let from = Math.max(0, points[0]! - leadMs)
  let previous = points[0]!
  for (const t of points.slice(1)) {
    if (t - previous > gapMs) {
      ranges.push({ from, to: Math.min(durationMs, previous + keepMs) })
      from = Math.max(0, t - leadMs)
    }
    previous = t
  }
  ranges.push({ from, to: Math.min(durationMs, previous + tailMs) })
  return ranges.filter(range => range.to > range.from)
}

/** One output frame: show `file` for `seconds` of the exported clip. */
export interface OutputFrame { file: string; seconds: number }

/** Frames intersected with the keep ranges, in output order. A frame covers
 *  until the next frame (or the recording's end); kept slices shorter than
 *  one output frame at 30 fps merge into their neighbour's time. */
export function outputFrames(frames: readonly RecordFrame[], durationMs: number, ranges: readonly KeepRange[]): OutputFrame[] {
  const out: OutputFrame[] = []
  for (let i = 0; i < frames.length; i++) {
    const start = frames[i]!.t
    const end = i + 1 < frames.length ? frames[i + 1]!.t : durationMs
    let kept = 0
    for (const range of ranges) {
      const overlap = Math.min(end, range.to) - Math.max(start, range.from)
      if (overlap > 0) kept += overlap
    }
    if (kept <= 0) continue
    const seconds = kept / 1000
    const last = out[out.length - 1]
    if (last && last.file === frames[i]!.file) last.seconds += seconds
    else out.push({ file: frames[i]!.file, seconds })
  }
  // The concat demuxer needs the last file repeated for its duration to count.
  return out.filter(frame => frame.seconds >= 1 / 60)
}

/** The concat-demuxer list ffmpeg reads: each file with its duration, the
 *  last file repeated once (the demuxer drops a trailing duration). */
export function concatList(frames: readonly OutputFrame[]): string {
  const lines: string[] = []
  for (const frame of frames) {
    lines.push(`file '${frame.file.replaceAll("'", "'\\''")}'`)
    lines.push(`duration ${frame.seconds.toFixed(3)}`)
  }
  if (frames.length) lines.push(`file '${frames[frames.length - 1]!.file.replaceAll("'", "'\\''")}'`)
  return lines.join('\n') + '\n'
}

/** Export dimensions: the first frame's size, evened for H.264, capped at
 *  1920 wide so a huge viewport does not make a huge clip. */
export function exportSize(width: number, height: number): { width: number; height: number } {
  const scale = Math.min(1, 1920 / Math.max(1, width))
  const even = (value: number) => Math.max(2, Math.floor(value * scale / 2) * 2)
  return { width: even(width), height: even(height) }
}

/** The export command: 30 fps H.264, faststart (moov first, so the clip
 *  plays while it loads), frames scaled and padded to one size. */
export function exportArgs(listPath: string, outPath: string, size: { width: number; height: number }): string[] {
  return [
    '-y', '-loglevel', 'error',
    '-f', 'concat', '-safe', '0', '-i', listPath,
    '-vf', `fps=30,scale=${size.width}:${size.height}:force_original_aspect_ratio=decrease,pad=${size.width}:${size.height}:(ow-iw)/2:(oh-ih)/2,format=yuv420p`,
    '-c:v', 'libx264', '-preset', 'medium', '-crf', '20',
    '-movflags', '+faststart',
    outPath,
  ]
}

/** The poster frame: the first kept frame at or after the first activity. */
export function posterFrame(frames: readonly RecordFrame[], activity: readonly number[]): RecordFrame | null {
  if (!frames.length) return null
  const first = activity[0]
  if (first === undefined) return frames[0]!
  return frames.find(frame => frame.t >= first) ?? frames[frames.length - 1]!
}

export function formatDuration(ms: number): string {
  const total = Math.max(0, Math.round(ms / 1000))
  const minutes = Math.floor(total / 60), seconds = total % 60
  return `${minutes}:${String(seconds).padStart(2, '0')}`
}

export function formatBytes(bytes: number): string {
  if (bytes < 1024) return `${bytes} B`
  // Promote where rounding would read 1024 of the smaller unit, so a
  // recording just under 1 MB reads 1.0 MB, never 1024 KB.
  if (bytes < 1023.5 * 1024) return `${(bytes / 1024).toFixed(0)} KB`
  if (bytes < 1023.95 * 1024 * 1024) return `${(bytes / (1024 * 1024)).toFixed(1)} MB`
  return `${(bytes / (1024 * 1024 * 1024)).toFixed(1)} GB`
}
