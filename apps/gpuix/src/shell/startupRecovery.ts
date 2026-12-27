// When Koko can't start (#343): remember the last desktop version whose background service started, keep the
// failed start for the startup surface, and build diagnostics to paste into a report. Nothing here needs the
// daemon, and the diagnostics carry the version, platform and error only, never thread content.
import { readFileSync } from 'node:fs'
import { writeFile } from 'node:fs/promises'
import path from 'node:path'
import { errorMessage } from '../../../../packages/koko-client/src/problem.ts'

const FILE = 'desktop-last-started.json'

export interface StartupFailure {
  /** The desktop version that failed to start. */
  version: string
  /** The startup error itself, as the resolver threw it. The surface words it plainly and keeps the
   * technical text behind Show details; diagnostics read it with `errorMessage`. */
  error: unknown
  at: number
  /** The last version that started here, read when the start failed; null if none is recorded. */
  lastStarted: string | null
}

/** The last desktop version whose background service started in this data folder, or null. */
export function lastStartedVersion(root: string): string | null {
  try {
    const version = (JSON.parse(readFileSync(path.join(root, FILE), 'utf8')) as { version?: unknown }).version
    return typeof version === 'string' && version ? version : null
  } catch { return null }
}

/** Note a successful start. Written only when the version changes, so a normal start costs one small read. */
export async function recordStarted(root: string, version: string, now = Date.now()): Promise<void> {
  if (lastStartedVersion(root) === version) return
  await writeFile(path.join(root, FILE), JSON.stringify({ version, at: now }), { mode: 0o600 })
}

/** The release page for a version: an older build is installed from there, since the updater only moves forward. */
export const releasePage = (version: string) =>
  `https://github.com/efrizalde/koko/releases/tag/${encodeURIComponent(`release-v${version.replace(/^v/, '')}`)}`

/** The text Copy diagnostics puts on the clipboard. */
export function startupDiagnostics(failure: StartupFailure, platform = `${process.platform} ${process.arch}`): string {
  return [
    'Koko could not start',
    `Version: ${failure.version}`,
    `Last started: ${failure.lastStarted ?? 'unknown'}`,
    `Platform: ${platform}`,
    `Time: ${new Date(failure.at).toISOString()}`,
    `Error: ${errorMessage(failure.error)}`,
  ].join('\n')
}

// The current failed start, for the startup surface. Set by the local resolver, cleared when a start succeeds.
let current: StartupFailure | null = null
const listeners = new Set<() => void>()
export const startupFailure = () => current
export function setStartupFailure(next: StartupFailure | null) {
  if (current === next) return
  current = next
  for (const listener of listeners) listener()
}
export function subscribeStartupFailure(listener: () => void) {
  listeners.add(listener)
  return () => { listeners.delete(listener) }
}
