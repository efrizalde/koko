import { activeEnvironment, environmentKey } from './environment.ts'
// A small per-environment JSON store for UI state the desktop keeps in
// `localStorage` (sidebar width, dock width, project order, filters, drafts).
// Keys mirror the desktop's names (`koko.sidebar.width`, `koko.dock.width`)
// so the same setting reads the same everywhere.
//
// The file lives beside the daemon's data (`gpuix-ui.json` in `KOKO_DATA_DIR`
// or `~/.koko`). An explicit `KOKO_URL` endpoint has no local data dir, so
// it gets its own file named after a hash of the URL. Reads happen once, at
// first use. `save` only updates memory and arms a debounced write, so it is
// safe from a drag handler or an effect; the write itself is atomic (temp file,
// then rename) and runs off the render path. Every failure is swallowed: these
// are conveniences, and a read-only home must not break the app.
//
// One failure is not swallowed quietly: a state file that exists but cannot
// be parsed holds the user's drafts, so it is moved aside under a dated
// suffix before any fresh write can replace it, and the app tells the user
// once where it went (`takeStateFileNotice`). If the file cannot be moved
// aside either, nothing is written over it this session.
import { existsSync, mkdirSync, readFileSync, readdirSync, renameSync, rmSync, writeFileSync } from 'node:fs'
import { mkdir, rename, writeFile } from 'node:fs/promises'
import { createHash } from 'node:crypto'
import { homedir } from 'node:os'
import path from 'node:path'

const WRITE_DELAY_MS = 400

/** Background runs and Bun tests must leave the user's real ~/.koko alone. Fixtures use scratch dirs. */
export function writeAllowed(target: string, env: Record<string, string | undefined> = process.env, home = homedir()): boolean {
  if (env.GPUIX_BACKGROUND !== '1' && env.NODE_ENV !== 'test') return true
  const relative = path.relative(path.join(home, '.koko'), path.resolve(target))
  return relative === '..' || relative.startsWith('..' + path.sep) || path.isAbsolute(relative)
}
let warned = false

function filePath(): string {
  const env = activeEnvironment()
  const dir = env.dataDir
  if (env.id !== 'local' || (process.env.KOKO_URL && !process.env.KOKO_DATA_DIR)) return savedEnvironmentStateFile(dir, environmentKey())
  return path.join(dir, 'gpuix-ui.json')
}

/** The UI-state file of a saved (non-local) environment, so forgetting it can remove the state with it. */
export function savedEnvironmentStateFile(dir: string, key: string): string {
  return path.join(dir, `gpuix-ui-${createHash('sha1').update(key).digest('hex').slice(0, 12)}.json`)
}

let data: Record<string, unknown> | null = null
let file: string | null = null
let timer: ReturnType<typeof setTimeout> | undefined
let dirty = false
/** The state file exists but could not be moved aside: never write over it. */
let blocked = false
/** Set once when an unreadable state file was found; taken by the app for its one notice. */
let stateFileNotice: { preserved: string | null } | null = null

/** How many dated copies of an unreadable state file are kept. */
const PRESERVED_KEEP = 3

/** The dated name an unreadable state file is preserved under: `gpuix-ui.json.corrupt-2026-12-10T21-45-30`. */
export function preservedStateFileName(target: string, at: Date): string {
  const stamp = at.toISOString().replace(/\.\d+Z$/, '').replace(/:/g, '-')
  return `${target}.corrupt-${stamp}`
}

/** Drop all but the newest `keep` preserved copies beside `target`. Best effort. */
export function prunePreservedStateFiles(target: string, keep = PRESERVED_KEEP) {
  try {
    const dir = path.dirname(target)
    const prefix = `${path.basename(target)}.corrupt-`
    const copies = readdirSync(dir).filter(name => name.startsWith(prefix)).sort()
    for (const name of copies.slice(0, Math.max(0, copies.length - keep))) rmSync(path.join(dir, name), { force: true })
  } catch { /* pruning is housekeeping; the preserved file matters more */ }
}

export interface StateFileRead {
  data: Record<string, unknown>
  /** The state file existed but could not be read as saved state. */
  corrupt: boolean
  /** Where the unreadable file was moved, or null when it could not be moved. */
  preserved: string | null
}

/**
 * Read one state file. A missing file is a first launch and reads as empty.
 * A file that exists but does not parse as a JSON object is preserved under
 * a dated name (never overwritten) and reads as empty; when it cannot be
 * moved aside, `preserved` stays null and the caller must not write over it.
 */
export function readStateFile(target: string, at = new Date()): StateFileRead {
  let raw: string
  try {
    raw = readFileSync(target, 'utf8')
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === 'ENOENT') return { data: {}, corrupt: false, preserved: null }
    return preserveUnreadable(target, at)
  }
  try {
    const parsed: unknown = JSON.parse(raw)
    if (parsed && typeof parsed === 'object' && !Array.isArray(parsed)) return { data: parsed as Record<string, unknown>, corrupt: false, preserved: null }
  } catch { /* fall through to preservation */ }
  return preserveUnreadable(target, at)
}

function preserveUnreadable(target: string, at: Date): StateFileRead {
  if (!writeAllowed(target)) return { data: {}, corrupt: true, preserved: null }
  const preserved = preservedStateFileName(target, at)
  try {
    renameSync(target, preserved)
  } catch {
    return { data: {}, corrupt: true, preserved: null }
  }
  prunePreservedStateFiles(target)
  return { data: {}, corrupt: true, preserved }
}

function read(): Record<string, unknown> {
  if (data) return data
  file = filePath()
  const result = readStateFile(file)
  serialized.clear()
  data = result.data
  if (result.corrupt) {
    blocked = result.preserved === null
    stateFileNotice = { preserved: result.preserved }
  }
  return data
}

/** The wording of the one startup notice for an unreadable state file. */
export function stateFileNoticeText(preserved: string | null): { title: string; description: string } {
  return {
    title: 'Saved drafts could not be read',
    description: preserved
      ? `The saved UI state file was unreadable, so it was kept as ${preserved}. New drafts will save normally.`
      : 'The saved UI state file was unreadable and could not be moved aside, so it was left untouched. Drafts typed now are kept for this session only.',
  }
}

/** The one notice for an unreadable state file found at startup, or null. Taken once. */
export function takeStateFileNotice(): { title: string; description: string } | null {
  read()
  if (!stateFileNotice) return null
  const { preserved } = stateFileNotice
  stateFileNotice = null
  return stateFileNoticeText(preserved)
}

const serialized = new Map<string, string>()
let writeQueue: Promise<void> = Promise.resolve()

/**
 * The state file's JSON body, composed from each key's cached serialization.
 * `save` already stringified the value it was given (to tell a change from a
 * repeat), and the drafts value can hold up to 100 drafts with inline
 * attachment bytes, so stringifying the whole store again at flush time
 * doubled that work on every typing pause. Keys never saved this session
 * (read back from the file at startup) are stringified once and cached.
 * Values are treated as immutable once saved: mutating a saved object in
 * place is only picked up when it is saved again, which refreshes its cache
 * entry. Keys whose value has no JSON form are dropped, as
 * `JSON.stringify` on the whole store dropped them.
 */
export function serializeStateFile(store: Record<string, unknown>, cache: Map<string, string>): string {
  const parts: string[] = []
  for (const [key, value] of Object.entries(store)) {
    let json = cache.get(key)
    if (json === undefined) {
      json = JSON.stringify(value)
      if (json === undefined) continue
      cache.set(key, json)
    }
    parts.push(`${JSON.stringify(key)}:${json}`)
  }
  return `{${parts.join(',')}}`
}

function prepareFlush(): { target: string; body: string } | null {
  clearTimeout(timer)
  timer = undefined
  if (!dirty || !data || !file) return null
  if (blocked) return null
  dirty = false
  if (!writeAllowed(file)) {
    if (!warned) { warned = true; console.error(`gpuix persist: automation run, not writing ${file}`) }
    return null
  }
  return { target: file, body: serializeStateFile(data, serialized) }
}

/** Write pending changes now. Process exit calls this synchronously. */
export function flush() {
  const job = prepareFlush()
  if (!job) return
  try {
    mkdirSync(path.dirname(job.target), { recursive: true })
    const tmp = `${job.target}.${process.pid}.tmp`
    writeFileSync(tmp, job.body)
    renameSync(tmp, job.target)
  } catch {
    // The write stays pending: `prepareFlush` already cleared `dirty`, and
    // re-saving the same value is a no-op in `save`, so without this the
    // close and exit flushes would never retry and the draft would be lost
    // on restart. The next change, close, or exit tries again.
    dirty = true
  }
}

export async function flushBeforeClose() {
  clearTimeout(timer)
  await writeQueue
  flush()
}

/** Async debounce flush so large draft writes never block keystroke frames. */
function flushAsync() {
  const job = prepareFlush()
  if (!job) return
  writeQueue = writeQueue.then(async () => {
    try {
      await mkdir(path.dirname(job.target), { recursive: true })
      const tmp = `${job.target}.${process.pid}.tmp`
      await writeFile(tmp, job.body)
      await rename(tmp, job.target)
    } catch {
      // Stays pending, like the sync flush above: the close flush retries it.
      dirty = true
    }
  })
}

let exitHooked = false
function hookExit() {
  if (exitHooked) return
  exitHooked = true
  process.on('exit', flush)
}

/** The saved value for `key`, or `fallback` when it was never saved. */
export function load<T>(key: string, fallback: T): T {
  const value = read()[key]
  return value === undefined ? fallback : (value as T)
}

/** Remember `value` under `key`; `undefined` forgets it. Written shortly after the last change. */
export function save(key: string, value: unknown) {
  const store = read()
  if (value === undefined) {
    if (!(key in store)) return
    delete store[key]
    serialized.delete(key)
  } else {
    const nextJson = JSON.stringify(value)
    const prevJson = serialized.get(key) ?? (key in store ? JSON.stringify(store[key]) : undefined)
    if (nextJson === prevJson) return
    store[key] = value
    if (nextJson !== undefined) serialized.set(key, nextJson)
    else serialized.delete(key)
  }
  dirty = true
  hookExit()
  clearTimeout(timer)
  timer = setTimeout(flushAsync, WRITE_DELAY_MS)
}

/** Whether the store file exists yet (first launch has nothing to restore). */
export const hasSavedState = () => existsSync(filePath())

/** The state file itself, for an "open config file" action on a saved value. */
export function stateFilePath(): string {
  read()
  return file ?? filePath()
}
