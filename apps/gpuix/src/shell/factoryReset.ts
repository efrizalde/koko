// Settings → Storage → Reset Koko: what a factory reset erases, and the erasing itself.
//
// The window that asks for a reset stops the daemon, then starts a new copy of the app and quits (`factoryResetRun.ts`).
// That new copy erases the folders below before it opens any of them (`main.tsx` imports this module first), so nothing
// this app holds open (SQLite stores, the embedded browser's profile, logs) can lock a file on Windows. It then starts as a
// first launch: an empty daemon folder means onboarding has not run.
//
// The request travels as a marker file in the temp folder, named by `KOKO_FACTORY_RESET`. The marker is used once and
// expires, so an environment that keeps the variable (a shell that exported it, a relaunch that copied it) erases nothing.
// This module imports only Node and `platform/os.ts`: it runs before the rest of the app loads.
import { existsSync, readFileSync, rmSync, unlinkSync, writeFileSync } from 'node:fs'
import { randomUUID } from 'node:crypto'
import { tmpdir } from 'node:os'
import path from 'node:path'
import { appCacheDir, desktopConfigDir, gpuixConfigDir, gpuixLocalDir, homeFor, osContext, pathFor, type OsContext } from '../platform/os.ts'

export const RESET_ENV = 'KOKO_FACTORY_RESET'
/** How long a marker stays good: the new copy reads it within seconds of the old one writing it. */
export const MARKER_TTL_MS = 2 * 60_000
const MARKER_NAME = /^koko-factory-reset-[0-9a-f-]{36}\.json$/

/** The daemon's folder (threads, projects, settings, worktrees, agent accounts): `KOKO_DATA_DIR`, else `~/.koko`. */
export const daemonDataDir = (ctx: OsContext = osContext()) => ctx.env.KOKO_DATA_DIR ?? pathFor(ctx.platform).join(ctx.home, '.koko')

/**
 * Every folder Koko keeps on this computer, each once: the daemon's data, the app's settings and per-machine files, its
 * caches, and the machine registry. A scratch `KOKO_CLIENT_CONFIG_DIR` (checks) stands in for all the app's folders.
 */
export function resetFolders(ctx: OsContext = osContext()): string[] {
  const p = pathFor(ctx.platform)
  const folders = [
    daemonDataDir(ctx),
    gpuixConfigDir(ctx),
    gpuixLocalDir(ctx),
    ctx.env.KOKO_CLIENT_CONFIG_DIR ?? appCacheDir('koko-gpuix', ctx),
    desktopConfigDir(ctx),
    ...(ctx.env.KOKO_GPUIX_CREDENTIALS_DIR ? [ctx.env.KOKO_GPUIX_CREDENTIALS_DIR] : []),
  ].map(folder => p.resolve(folder))
  const fold = (value: string) => ctx.platform === 'win32' || ctx.platform === 'darwin' ? value.toLowerCase() : value
  const seen = new Set<string>()
  return folders.filter(folder => !seen.has(fold(folder)) && !!seen.add(fold(folder)))
}

/**
 * Whether `folder` may be erased: an absolute folder below the home folder's level that holds neither the home folder nor
 * the running app. A misset `KOKO_DATA_DIR` (`~`, `/`, the install folder) is refused, never emptied.
 */
export function safeToErase(folder: string, ctx: OsContext = osContext(), execPath = process.execPath): boolean {
  const p = pathFor(ctx.platform)
  if (!p.isAbsolute(folder)) return false
  const fold = (value: string) => {
    const resolved = p.resolve(value).replace(/[\\/]+$/, '')
    return ctx.platform === 'win32' || ctx.platform === 'darwin' ? resolved.toLowerCase() : resolved
  }
  const target = fold(folder)
  const inside = (child: string, parent: string) => child === parent || child.startsWith(`${parent}${p.sep}`)
  if (target === fold(p.parse(p.resolve(folder)).root)) return false
  if (inside(fold(homeFor(ctx.platform, ctx.env)), target)) return false
  return !inside(fold(execPath), target)
}

export interface ResetMarker { parent: number; at: number }

/** Write the request for the next copy of the app; the returned path is `KOKO_FACTORY_RESET`'s value. */
export function writeResetMarker(parent = process.pid, now = Date.now(), dir = tmpdir()): string {
  const file = path.join(dir, `koko-factory-reset-${randomUUID()}.json`)
  writeFileSync(file, JSON.stringify({ parent, at: now } satisfies ResetMarker), { mode: 0o600, flag: 'wx' })
  return file
}

/** The request `value` names, used up: null for anything but a fresh marker in the temp folder. */
export function takeResetMarker(value: string | undefined, now = Date.now(), dir = tmpdir()): ResetMarker | null {
  if (!value || path.resolve(path.dirname(value)) !== path.resolve(dir) || !MARKER_NAME.test(path.basename(value))) return null
  let marker: ResetMarker
  try { marker = JSON.parse(readFileSync(value, 'utf8')) as ResetMarker } catch { return null }
  try { unlinkSync(value) } catch { /* Already used. */ }
  if (!Number.isInteger(marker.parent) || !Number.isFinite(marker.at) || marker.at > now || now - marker.at > MARKER_TTL_MS) return null
  return marker
}

const pause = (ms: number): void => { Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, ms) }
const alive = (pid: number) => { try { process.kill(pid, 0); return true } catch (error) { return (error as NodeJS.ErrnoException).code === 'EPERM' } }

/** Remove `folder`, trying again while a just-exited process still holds a file (Windows releases handles a moment late). */
export function eraseFolder(folder: string, remove: (folder: string) => void = dir => rmSync(dir, { recursive: true, force: true }), wait = pause, attempts = 12): string | null {
  for (let attempt = 1; ; attempt++) {
    try { remove(folder); return null } catch (error) {
      if (attempt >= attempts) return (error as Error).message
      wait(250)
    }
  }
}

/**
 * Run a pending reset: wait for the window that asked to quit, erase every folder, and drop the request from this
 * process's environment so nothing it starts inherits it. Synchronous, so it finishes before the next import runs.
 */
export function runPendingReset(env: NodeJS.ProcessEnv = process.env) {
  const value = env[RESET_ENV]
  if (value === undefined) return
  delete env[RESET_ENV]
  const marker = takeResetMarker(value)
  if (!marker) { console.error('[reset] ignored an expired or unknown reset request'); return }
  const deadline = Date.now() + 20_000
  while (marker.parent !== process.pid && alive(marker.parent) && Date.now() < deadline) pause(100)
  const ctx = osContext()
  for (const folder of resetFolders(ctx)) {
    if (!existsSync(folder)) continue
    if (!safeToErase(folder, ctx)) { console.error(`[reset] kept ${folder}: it holds your home folder or the app`); continue }
    const failure = eraseFolder(folder)
    console.error(failure ? `[reset] could not erase all of ${folder}: ${failure}` : `[reset] erased ${folder}`)
  }
}

runPendingReset()
