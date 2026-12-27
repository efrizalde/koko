import { afterEach, beforeEach, describe, expect, test } from 'bun:test'
import { existsSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import path from 'node:path'
import type { WebEvent } from '../native/webview.ts'
import { onComposerAttachFile } from '../composer/store.ts'
import { resolvedAppearance } from '../settings/appearance.ts'
import { dismissRecording, recordState, setRecorderHost, startRecording, stopRecording, subscribeRecordings, type RecorderHost } from './recorder.ts'

// A 1x1 PNG the fake page "renders"; the counter byte makes frames differ.
const PNG = Buffer.from('iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mP8z8BQDwAEhQGAhKmMIQAAAABJRU5ErkJggg==', 'base64')

class FakeHost implements RecorderHost {
  available = true
  listeners = new Set<(event: WebEvent) => void>()
  scripts: string[] = []
  docs = new Set<string>()
  frameCount = 0
  snapshot(id: string, file: string, token: number) {
    this.frameCount++
    const bytes = Buffer.concat([PNG, Buffer.from([this.frameCount % 251])])
    writeFileSync(file, bytes)
    queueMicrotask(() => this.emit({ id, type: 'snapshot', token, ok: true, path: file, width: 64, height: 48 }))
  }
  frame(_id: string, script: string) { this.scripts.push(script); return Promise.resolve('ready') }
  subscribe(listener: (event: WebEvent) => void) { this.listeners.add(listener); return () => { this.listeners.delete(listener) } }
  documents() { return [...this.docs] }
  emit(event: WebEvent) { for (const listener of this.listeners) listener(event) }
  input(id: string, event: unknown) { this.emit({ id, type: 'frameMessage', data: { kind: 'record', event } as never }) }
}

const sleep = (ms: number) => new Promise(resolve => setTimeout(resolve, ms))
const THREAD = 'thread-recorder-test'
// Export needs ffmpeg with libx264; machines without it take the honest
// failed branch (recording kept, install offered), which the tests assert.
const canExport = (() => {
  try {
    const probe = Bun.spawnSync(['ffmpeg', '-hide_banner', '-encoders'])
    return probe.exitCode === 0 && probe.stdout.toString().includes('libx264')
  } catch { return false }
})()

let host: FakeHost
let outDir: string
let attached: string[]
let detach: () => void

beforeEach(() => {
  host = new FakeHost()
  host.docs.add(`preview:${THREAD}`)
  setRecorderHost(host)
  outDir = mkdtempSync(path.join(tmpdir(), 'koko-recordings-test-'))
  process.env.KOKO_RECORDINGS_DIR = outDir
  attached = []
  detach = onComposerAttachFile(`main:thread:${THREAD}`, file => { attached.push(file) })
})

afterEach(async () => {
  detach()
  delete process.env.KOKO_RECORDINGS_DIR
  dismissRecording(THREAD)
  rmSync(outDir, { recursive: true, force: true })
})

describe('recorder lifecycle', () => {
  test('records frames and input, exports a clip, attaches it', async () => {
    expect(startRecording(THREAD)).toBe(true)
    expect(recordState(THREAD).phase).toBe('recording')
    const start = host.scripts.find(script => script.includes('__kokoRecorder.start'))
    expect(start).toContain(`"appearance":${JSON.stringify(resolvedAppearance())}`)
    await sleep(160)
    host.input(`preview:${THREAD}`, { t: 100, kind: 'click', x: 10, y: 12, button: 0 })
    host.input(`preview:${THREAD}`, { t: 120, kind: 'key', label: 'Enter', masked: false })
    host.input(`preview:${THREAD}`, { t: 140, kind: 'key', label: 'hunter2', masked: true })
    await sleep(120)
    const mid = recordState(THREAD)
    expect(mid.frames).toBeGreaterThan(1)
    expect(mid.maskedKeys).toBe(1)
    await stopRecording(THREAD)
    const done = recordState(THREAD)
    if (!canExport) {
      expect(done.phase).toBe('failed')
      expect(done.needsFfmpeg).toBe(true)
      return
    }
    expect(done.phase).toBe('ready')
    expect(done.result?.attached).toBe(true)
    expect(done.result?.path.endsWith('.mp4')).toBe(true)
    expect(existsSync(done.result!.path)).toBe(true)
    expect(done.result?.posterPath && existsSync(done.result.posterPath)).toBe(true)
    expect(attached).toEqual([done.result!.path])
    expect(host.scripts.some(script => script.includes('__kokoRecorder.stop'))).toBe(true)
    // The clip itself: H.264 at 30 fps with the moov atom first (faststart).
    const probe = Bun.spawnSync(['ffprobe', '-v', 'error', '-select_streams', 'v:0', '-show_entries', 'stream=codec_name,r_frame_rate', '-of', 'csv=p=0', done.result!.path])
    if (probe.exitCode === 0) {
      expect(probe.stdout.toString()).toContain('h264')
      expect(probe.stdout.toString()).toContain('30/1')
      const head = Buffer.from(await Bun.file(done.result!.path).slice(0, 64).arrayBuffer()).toString('latin1')
      expect(head.indexOf('moov')).toBeGreaterThan(-1)
      expect(head.indexOf('moov')).toBeLessThan(head.indexOf('mdat') === -1 ? 64 : head.indexOf('mdat'))
    }
  })

  test('a closed tab ends the recording and keeps what was captured', async () => {
    expect(startRecording(THREAD)).toBe(true)
    await sleep(160)
    host.docs.delete(`preview:${THREAD}`)
    await new Promise<void>(resolve => {
      const unsubscribe = subscribeRecordings(() => {
        const { phase } = recordState(THREAD)
        if (phase === 'ready' || phase === 'failed') {
          unsubscribe()
          resolve()
        }
      })
    })
    const done = recordState(THREAD)
    if (!canExport) {
      // The capture is kept for export even when the encoder is missing.
      expect(done.phase).toBe('failed')
      expect(done.needsFfmpeg).toBe(true)
      return
    }
    expect(done.phase).toBe('ready')
    expect(done.result?.notice).toContain('tab closed')
    expect(existsSync(done.result!.path)).toBe(true)
  })

  test('identical pictures are kept once', async () => {
    host.snapshot = (id: string, file: string, token: number) => {
      writeFileSync(file, PNG)
      queueMicrotask(() => host.emit({ id, type: 'snapshot', token, ok: true, path: file, width: 64, height: 48 }))
    }
    expect(startRecording(THREAD)).toBe(true)
    await sleep(200)
    expect(recordState(THREAD).frames).toBe(1)
    await stopRecording(THREAD)
    expect(recordState(THREAD).phase).toBe(canExport ? 'ready' : 'failed')
  })

  test('starting twice is refused', async () => {
    expect(startRecording(THREAD)).toBe(true)
    expect(startRecording(THREAD)).toBe(false)
    await stopRecording(THREAD)
  })

  test('only one preview tab may record at a time, with a clear conflict', async () => {
    const other = 'thread-recorder-other'
    host.docs.add(`preview:${other}`)
    expect(startRecording(THREAD)).toBe(true)
    expect(startRecording(other)).toBe(false)
    const conflicted = recordState(other)
    expect(conflicted.phase).toBe('failed')
    expect(conflicted.failure).toBe('conflict')
    expect(conflicted.error).toContain('already recording')
    expect(startRecording(other)).toBe(false)
    expect(recordState(other).error).toBe(conflicted.error)
    expect(recordState(other).revision).toBe(conflicted.revision + 1)
    expect(recordState(THREAD).phase).toBe('recording')
    await stopRecording(THREAD)
    dismissRecording(other)
  })

  test('arming a page that is not running is an honest unavailable', () => {
    const missing = 'thread-recorder-missing'
    expect(startRecording(missing)).toBe(false)
    const unavailable = recordState(missing)
    expect(unavailable.phase).toBe('failed')
    expect(unavailable.failure).toBe('unavailable')
    expect(startRecording(missing)).toBe(false)
    expect(recordState(missing).error).toBe(unavailable.error)
    expect(recordState(missing).revision).toBe(unavailable.revision + 1)
    dismissRecording(missing)
  })
})
