import { browserOwner } from './identity.ts'
// Preview recording sessions: capture the tab viewport as frames streamed to
// disk, collect the input events the page reports, then export a clip and
// attach it to the thread's draft. Frames are snapshots of the embedded page
// only (never the screen), kept only when the picture changes, so a long
// recording costs disk in proportion to what actually happened. A session
// writes a manifest as it goes; if the tab closes or the app stops mid
// recording, the manifest is what recovery finalizes or discards.
import { useSyncExternalStore } from 'react'
import { copyFileSync, existsSync, mkdirSync, readFileSync, readdirSync, renameSync, rmSync, statSync, writeFileSync } from 'node:fs'
import { createHash } from 'node:crypto'
import { tmpdir } from 'node:os'
import path from 'node:path'
import { webHost, type WebEvent } from '../native/webview.ts'
import { activeEnvironment } from '../shell/environment.ts'
import { load, save } from '../shell/persist.ts'
import { attachFileToComposer } from '../composer/store.ts'
import { problemSentence } from '../problems/sentence.ts'
import { errorMessage } from '../../../../packages/koko-client/src/problem.ts'
import { previewDocumentId } from './Surface.tsx'
import { RECORDER_STOP_SCRIPT, recorderStartScript } from './recordScript.ts'
import { resolvedAppearance } from '../settings/appearance.ts'
import {
  activityTimes, concatList, exportArgs, exportSize, outputFrames, keepRanges, posterFrame,
  recordEvent, recordSettings, type OutputFrame, type RecordEvent, type RecordFrame, type RecordSettings,
} from './recordTimeline.ts'

export type RecordPhase = 'idle' | 'recording' | 'exporting' | 'ready' | 'failed'

/** Why a capture failed, typed and honest: never a silent empty recording. */
export type RecordFailureKind = 'conflict' | 'unavailable' | 'timeout' | 'renderer-gone' | 'export'

export interface RecordResult {
  /** The exported clip on this machine. */
  path: string
  posterPath: string | null
  durationMs: number
  bytes: number
  /** True once the clip is in the thread's draft (or queued for its composer). */
  attached: boolean
  notice?: string
}

export interface RecordState {
  phase: RecordPhase
  /** Advances only when the strip's spoken result changes, not per frame. */
  revision: number
  startedAt: number
  frames: number
  events: number
  maskedKeys: number
  result?: RecordResult
  error?: string
  /** The typed reason behind `error` when the phase is `failed`. */
  failure?: RecordFailureKind
  /** The export needs ffmpeg, which is not installed yet. */
  needsFfmpeg?: boolean
  settings: RecordSettings
}

const idle = (settings: RecordSettings): RecordState => ({ phase: 'idle', revision: 0, startedAt: 0, frames: 0, events: 0, maskedKeys: 0, settings })
const states = new Map<string, RecordState>()
const listeners = new Set<() => void>()
const emit = () => listeners.forEach(listener => listener())
// Cached: `useSyncExternalStore` needs a stable snapshot for threads with no session.
let idleCache: RecordState | null = null
export const recordState = (threadId: string): RecordState => states.get(threadId) ?? (idleCache ??= idle(currentSettings()))
export const useRecording = (threadId: string) => useSyncExternalStore(listener => { listeners.add(listener); return () => { listeners.delete(listener) } }, () => recordState(threadId))
export const subscribeRecordings = (listener: () => void) => { listeners.add(listener); return () => { listeners.delete(listener) } }
export const recordingThreads = () => [...states].filter(([, s]) => s.phase === 'recording').map(([id]) => id)

function patch(threadId: string, next: Partial<RecordState>, forceSpoken = false) {
  const current = recordState(threadId)
  const spokenChanged = forceSpoken
    || (next.phase !== undefined && next.phase !== current.phase)
    || (next.error !== undefined && next.error !== current.error)
    || (next.result !== undefined && next.result !== current.result)
    || (next.needsFfmpeg !== undefined && next.needsFfmpeg !== current.needsFfmpeg)
  states.set(threadId, { ...current, ...next, revision: current.revision + (spokenChanged ? 1 : 0) })
  emit()
}

export function currentSettings(): RecordSettings {
  return recordSettings(load('koko.preview.record', null))
}

export function setRecordSettings(threadId: string, settings: RecordSettings) {
  save('koko.preview.record', settings)
  idleCache = idle(settings)
  patch(threadId, { settings })
}

/** The slice of the web host the recorder drives; tests stand in a fake. */
export interface RecorderHost {
  available: boolean
  snapshot(id: string, path: string, token: number): void
  frame(id: string, script: string): Promise<unknown>
  subscribe(listener: (event: WebEvent) => void): () => void
  documents(): string[]
}

const MAX_DURATION_MS = 10 * 60_000
const MAX_EVENTS = 20_000
const SESSION_PREFIX = 'koko-recording-'

interface Manifest {
  threadId: string
  epoch: number
  settings: RecordSettings
  state: 'recording' | 'stopped' | 'exported'
  frames: RecordFrame[]
  events: RecordEvent[]
  durationMs: number
}

interface Session {
  threadId: string
  documentId: string
  dir: string
  epoch: number
  settings: RecordSettings
  frames: RecordFrame[]
  events: RecordEvent[]
  token: number
  inFlight: number
  inFlightAt: number
  lastHash: string
  missingTicks: number
  /** Consecutive snapshot failures / unanswered snapshots (`timeout`). */
  failedSnapshots: number
  staleSnapshots: number
  timer: ReturnType<typeof setTimeout> | undefined
  manifestTimer: ReturnType<typeof setInterval> | undefined
  unsubscribe: () => void
  stopping: boolean
  appearance: 'light' | 'dark'
}

const sessions = new Map<string, Session>()
let host: RecorderHost = webHost

/** Test seam: drive the recorder against a fake page host. */
export function setRecorderHost(next: RecorderHost) { host = next }

const scratchDir = () => tmpdir()
const sessionDir = (threadId: string, epoch: number) => path.join(scratchDir(), `${SESSION_PREFIX}${threadId.slice(0, 8)}-${epoch}`)

function recordingsDir(): string {
  const env = activeEnvironment()
  const dir = process.env.KOKO_RECORDINGS_DIR || (env.local && env.dataDir ? path.join(env.dataDir, 'recordings') : path.join(scratchDir(), 'koko-recordings'))
  mkdirSync(dir, { recursive: true })
  return dir
}

function writeManifest(dir: string, manifest: Manifest) {
  try { writeFileSync(path.join(dir, 'session.json'), JSON.stringify(manifest)) } catch { /* the next write retries */ }
}

const sessionManifest = (session: Session, state: Manifest['state'], durationMs = 0): Manifest => ({
  threadId: session.threadId, epoch: session.epoch, settings: session.settings, state, frames: session.frames, events: session.events, durationMs,
})

function readManifest(dir: string): Manifest | null {
  try {
    const parsed = JSON.parse(readFileSync(path.join(dir, 'session.json'), 'utf8')) as Manifest
    return parsed && typeof parsed.threadId === 'string' && Array.isArray(parsed.frames) ? parsed : null
  } catch { return null }
}

/**
 * Arm a recording. Only one preview tab may record at a time, and only the
 * person arms it: nothing a page does can start capture. A second arm gets
 * a clear conflict, and an unavailable page an honest unavailable, never a
 * silent no-op that looks like recording.
 */
export function startRecording(threadId: string): boolean {
  if (sessions.has(threadId)) return false
  if (sessions.size > 0) {
    patch(threadId, { phase: 'failed', failure: 'conflict', error: 'Another preview tab is already recording. Stop that recording first, then record this tab.', result: undefined, needsFfmpeg: undefined }, true)
    return false
  }
  if (!host.available || !host.documents().includes(previewDocumentId(threadId))) {
    patch(threadId, { phase: 'failed', failure: 'unavailable', error: 'This page is not running in the preview, so there is nothing to record.', result: undefined, needsFfmpeg: undefined }, true)
    return false
  }
  const settings = currentSettings()
  const appearance = resolvedAppearance()
  const epoch = Date.now()
  const dir = sessionDir(threadId, epoch)
  mkdirSync(dir, { recursive: true })
  const documentId = previewDocumentId(threadId)
  const session: Session = {
    threadId, documentId, dir, epoch, settings,
    frames: [], events: [], token: 0, inFlight: 0, inFlightAt: 0, lastHash: '', missingTicks: 0, failedSnapshots: 0, staleSnapshots: 0,
    timer: undefined, manifestTimer: undefined, unsubscribe: () => {}, stopping: false, appearance,
  }
  sessions.set(threadId, session)
  patch(threadId, { phase: 'recording', startedAt: epoch, frames: 0, events: 0, maskedKeys: 0, result: undefined, error: undefined, failure: undefined, needsFfmpeg: undefined, settings })
  writeManifest(session.dir, sessionManifest(session, 'recording'))
  session.unsubscribe = host.subscribe(event => onHostEvent(session, event))
  installScript(session)
  session.manifestTimer = setInterval(() => writeManifest(session.dir, sessionManifest(session, 'recording')), 5000)
  scheduleTick(session)
  return true
}

function installScript(session: Session) {
  const config = { epoch: session.epoch, cursor: session.settings.cursor, rings: session.settings.rings, keys: session.settings.keys, mac: process.platform === 'darwin', appearance: session.appearance }
  void host.frame(session.documentId, recorderStartScript(config)).catch(() => { /* the page is still loading; `loaded` reinstalls */ })
}

function onHostEvent(session: Session, event: WebEvent) {
  if (event.id !== session.documentId || session.stopping) return
  if (event.type === 'snapshot') { onSnapshot(session, event); return }
  if (event.type === 'loaded' || event.type === 'created') {
    installScript(session)
    pushEvent(session, { t: Date.now() - session.epoch, kind: 'navigate', path: '' })
    return
  }
  if (event.type === 'terminated' || event.type === 'failed') {
    void stopRecording(session.threadId, 'The page stopped, so the recording ends there.', 'renderer-gone')
    return
  }
  if (event.type !== 'frameMessage' || event.data?.kind !== 'record') return
  const parsed = recordEvent(event.data.event)
  if (parsed) pushEvent(session, parsed)
}

function pushEvent(session: Session, event: RecordEvent) {
  if (event.kind === 'navigate' && !event.path) {
    const last = [...session.events].reverse().find(e => e.kind === 'navigate')
    if (last) return
  }
  session.events.push(event)
  if (session.events.length > MAX_EVENTS) {
    // Moves are the bulk and the least load-bearing: drop the oldest first.
    let excess = session.events.length - MAX_EVENTS
    session.events = session.events.filter(e => { if (excess > 0 && e.kind === 'move') { excess--; return false } return true })
    if (session.events.length > MAX_EVENTS) session.events.splice(0, session.events.length - MAX_EVENTS)
  }
  patch(session.threadId, { events: session.events.length, maskedKeys: session.events.filter(e => e.kind === 'key' && e.masked).length })
}

function scheduleTick(session: Session) {
  const interval = Math.round(1000 / session.settings.fps)
  session.timer = setTimeout(() => tick(session), interval)
}

function tick(session: Session) {
  if (session.stopping || !sessions.has(session.threadId)) return
  const elapsed = Date.now() - session.epoch
  if (elapsed >= MAX_DURATION_MS) { void stopRecording(session.threadId, 'Recording stopped at 10 minutes.'); return }
  if (!host.documents().includes(session.documentId)) {
    // The tab closed or its page went away: keep what was captured.
    if (++session.missingTicks >= 3) { void stopRecording(session.threadId, 'The tab closed, so the recording ends where the page went away.'); return }
  } else session.missingTicks = 0
  const interval = Math.round(1000 / session.settings.fps)
  if (session.inFlight && Date.now() - session.inFlightAt > interval * 3) {
    // Capture requests the page never answers are a typed timeout, not a
    // recording that silently holds nothing.
    if (++session.staleSnapshots >= 20) { void stopRecording(session.threadId, 'The page stopped answering capture requests, so the recording ends there.', 'timeout'); return }
    session.inFlight = 0
  }
  if (!session.inFlight) {
    session.inFlight = ++session.token
    session.inFlightAt = Date.now()
    host.snapshot(session.documentId, path.join(session.dir, 'scratch.png'), session.inFlight)
  }
  scheduleTick(session)
}

function onSnapshot(session: Session, event: WebEvent) {
  if (event.token !== session.inFlight) return
  session.inFlight = 0
  const scratch = path.join(session.dir, 'scratch.png')
  if (!event.ok || !existsSync(scratch)) {
    if (++session.failedSnapshots >= 30) void stopRecording(session.threadId, 'The page could not be captured, so the recording ends there.', 'unavailable')
    return
  }
  session.failedSnapshots = 0; session.staleSnapshots = 0
  let hash: string
  try { hash = createHash('sha1').update(readFileSync(scratch)).digest('hex') } catch { return }
  if (hash === session.lastHash) { rmSync(scratch, { force: true }); return }
  session.lastHash = hash
  const file = `frame-${String(session.frames.length + 1).padStart(6, '0')}.png`
  try { renameSync(scratch, path.join(session.dir, file)) } catch { return }
  session.frames.push({ t: Date.now() - session.epoch, file, width: event.width ?? 0, height: event.height ?? 0 })
  patch(session.threadId, { frames: session.frames.length })
}

export async function stopRecording(threadId: string, notice?: string, failure?: RecordFailureKind): Promise<void> {
  const session = sessions.get(threadId)
  if (!session || session.stopping) return
  session.stopping = true
  clearTimeout(session.timer)
  clearInterval(session.manifestTimer)
  session.unsubscribe()
  sessions.delete(threadId)
  void host.frame(session.documentId, RECORDER_STOP_SCRIPT).catch(() => {})
  const durationMs = Math.max(0, Date.now() - session.epoch)
  writeManifest(session.dir, sessionManifest(session, 'stopped', durationMs))
  patch(threadId, { phase: 'exporting' })
  await exportSession(session.dir, { threadId, epoch: session.epoch, settings: session.settings, state: 'stopped', frames: session.frames, events: session.events, durationMs }, notice, failure)
}

/** Export a stopped session's frames into a clip and attach it. Shared by the
 *  stop path, the ffmpeg retry, and crash recovery. */
export async function exportSession(dir: string, manifest: Manifest, notice?: string, failure?: RecordFailureKind): Promise<void> {
  const { threadId } = manifest
  const frames = manifest.frames.filter(frame => existsSync(path.join(dir, frame.file)))
  if (!frames.length) {
    patch(threadId, { phase: 'failed', failure: failure ?? 'unavailable', error: failure === 'timeout' ? 'The page did not answer capture requests, so nothing was recorded.' : failure === 'renderer-gone' ? 'The page stopped before anything was captured, so there is no recording to attach.' : 'Nothing was captured, so there is no recording to attach.', needsFfmpeg: undefined })
    rmSync(dir, { recursive: true, force: true })
    return
  }
  const durationMs = Math.max(manifest.durationMs, frames[frames.length - 1]!.t + 100)
  const activity = activityTimes(manifest.events, frames)
  const ranges = keepRanges(durationMs, activity)
  const output: OutputFrame[] = outputFrames(frames, durationMs, ranges).map(frame => ({ ...frame, file: path.join(dir, frame.file) }))
  if (!output.length) {
    patch(threadId, { phase: 'failed', failure: failure ?? 'unavailable', error: 'The recording held no moments to keep, so nothing was attached.', needsFfmpeg: undefined })
    rmSync(dir, { recursive: true, force: true })
    return
  }
  const listPath = path.join(dir, 'frames.txt')
  writeFileSync(listPath, concatList(output))
  const size = exportSize(frames[0]!.width || 1280, frames[0]!.height || 800)
  const stamp = new Date(manifest.epoch)
  const name = `recording-${stamp.getFullYear()}${String(stamp.getMonth() + 1).padStart(2, '0')}${String(stamp.getDate()).padStart(2, '0')}-${String(stamp.getHours()).padStart(2, '0')}${String(stamp.getMinutes()).padStart(2, '0')}${String(stamp.getSeconds()).padStart(2, '0')}.mp4`
  const outPath = path.join(recordingsDir(), name)
  const poster = posterFrame(frames, activity)
  const posterPath = poster ? path.join(recordingsDir(), name.replace(/\.mp4$/, '-poster.png')) : null
  try {
    const proc = Bun.spawn(['ffmpeg', ...exportArgs(listPath, outPath, size)], { stdout: 'ignore', stderr: 'pipe' })
    const [code, stderr] = await Promise.all([proc.exited, new Response(proc.stderr).text()])
    if (code !== 0) throw new Error(stderr.trim().slice(-300) || `ffmpeg exited ${code}`)
  } catch (error) {
    const missing = (error as NodeJS.ErrnoException).code === 'ENOENT' || /not found|No such file|Unknown encoder/i.test(errorMessage(error))
    patch(threadId, {
      phase: 'failed',
      failure: missing ? 'unavailable' : 'export',
      needsFfmpeg: missing || undefined,
      error: missing
        ? 'The recording is saved, but turning it into a video needs ffmpeg, which is not installed yet.'
        : problemSentence(error, { action: 'export the recording' }),
    })
    return
  }
  if (poster && posterPath) { try { copyFileSync(path.join(dir, poster.file), posterPath) } catch { /* the clip stands alone */ } }
  const bytes = statSync(outPath).size
  const clipMs = Math.round(output.reduce((sum, frame) => sum + frame.seconds, 0) * 1000)
  const attached = attachFileToComposer(`thread:${browserOwner(threadId)}`, outPath)
  patch(threadId, {
    phase: 'ready',
    error: undefined,
    needsFfmpeg: undefined,
    result: { path: outPath, posterPath: posterPath && existsSync(posterPath) ? posterPath : null, durationMs: clipMs, bytes, attached, ...(notice ? { notice } : {}) },
  })
  writeManifest(dir, { ...manifest, state: 'exported' })
  rmSync(dir, { recursive: true, force: true })
}

/** Retry the export after ffmpeg was installed (or any export failure). */
export async function retryExport(threadId: string): Promise<void> {
  const dirs = readdirSync(scratchDir()).filter(name => name.startsWith(SESSION_PREFIX)).map(name => path.join(scratchDir(), name))
  for (const dir of dirs) {
    const manifest = readManifest(dir)
    if (manifest?.threadId === threadId && manifest.state === 'stopped') {
      patch(threadId, { phase: 'exporting', error: undefined, failure: undefined, needsFfmpeg: undefined })
      await exportSession(dir, manifest)
      return
    }
  }
  patch(threadId, { phase: 'failed', failure: 'unavailable', error: 'The saved recording could not be found, so there is nothing to export.', needsFfmpeg: undefined })
}

/** Throw a finished or failed recording away: the strip clears and any saved
 *  frames go. An attached clip stays in the draft; removing it is the
 *  composer's own action. */
export function dismissRecording(threadId: string) {
  const state = recordState(threadId)
  if (state.phase === 'recording' || state.phase === 'exporting') return
  patch(threadId, { phase: 'idle', result: undefined, error: undefined, failure: undefined, needsFfmpeg: undefined, frames: 0, events: 0, maskedKeys: 0 })
  for (const name of readdirSync(scratchDir())) {
    if (!name.startsWith(SESSION_PREFIX)) continue
    const dir = path.join(scratchDir(), name)
    if (readManifest(dir)?.threadId === threadId) rmSync(dir, { recursive: true, force: true })
  }
}

/** Copy the finished clip (and its poster) into a folder the person picked. */
export function saveRecordingCopy(threadId: string, folder: string): string | null {
  const result = recordState(threadId).result
  if (!result) return null
  const target = path.join(folder, path.basename(result.path))
  copyFileSync(result.path, target)
  if (result.posterPath) { try { copyFileSync(result.posterPath, path.join(folder, path.basename(result.posterPath))) } catch { /* poster is a bonus */ } }
  return target
}

let recovered = false
/** Sessions a previous run left mid-recording: finalize what they captured
 *  (attached with a notice), or discard them with one. Runs once per launch. */
export async function recoverRecordings(): Promise<void> {
  if (recovered) return
  recovered = true
  let names: string[] = []
  try { names = readdirSync(scratchDir()).filter(name => name.startsWith(SESSION_PREFIX)) } catch { return }
  for (const name of names) {
    const dir = path.join(scratchDir(), name)
    const manifest = readManifest(dir)
    if (!manifest) { rmSync(dir, { recursive: true, force: true }); continue }
    if (manifest.state === 'exported' || sessions.has(manifest.threadId)) { rmSync(dir, { recursive: true, force: true }); continue }
    const frames = manifest.frames.filter(frame => existsSync(path.join(dir, frame.file)))
    if (frames.length < 2) {
      patch(manifest.threadId, { phase: 'failed', failure: 'unavailable', error: 'A recording from before Koko closed held too little to keep, so it was discarded.' })
      rmSync(dir, { recursive: true, force: true })
      continue
    }
    const durationMs = Math.max(manifest.durationMs, frames[frames.length - 1]!.t + 100)
    patch(manifest.threadId, { phase: 'exporting', frames: frames.length, events: manifest.events.length })
    await exportSession(dir, { ...manifest, frames, durationMs }, 'Recovered from before Koko closed, so it ends where the recording stopped.')
  }
}
