// Pure policy for preview page polish (#309): how hidden and user mute
// combine, how a crashed page may reload itself, and which local files are
// watched for changes. `Surface.tsx` owns the live wiring; everything here
// is testable without a page.

/** A page is silent while it is hidden, and stays silent on return only
 *  when the person muted it. The native hosts enforce the same rule; this
 *  is the state the chrome sends them. */
export const effectiveMuted = (userMuted: boolean | undefined, visible: boolean): boolean => !!userMuted || !visible

/** Crash auto-reload bounds: at most this many reloads inside the window,
 *  with growing delay, then an honest error state with manual retry. */
export const CRASH_MAX_RELOADS = 3
export const CRASH_WINDOW_MS = 60_000

/**
 * The delay before the next automatic reload after a renderer crash, or
 * null when the budget inside the window is spent. `attempts` holds the
 * times of earlier automatic reloads; stale ones outside the window do
 * not count, so a page that crashes once an hour keeps recovering while a
 * crash loop stops instead of spinning forever.
 */
export function crashReloadDelay(attempts: readonly number[], now: number): number | null {
  const recent = attempts.filter(at => now - at < CRASH_WINDOW_MS)
  if (recent.length >= CRASH_MAX_RELOADS) return null
  return 1000 * 2 ** recent.length
}

/** Only a local file preview on this machine is watched: a remote session
 *  never watches a filesystem it cannot see, and a server page reloads
 *  through its own live-reload channel. */
export function watchableLocalFile(entry: { kind: string; machine?: unknown } | undefined, local: boolean): boolean {
  return !!entry && entry.kind === 'file' && !entry.machine && local
}

/**
 * The file a file preview is showing now: the opened file, or the sibling
 * the bridge navigated to under the preview root. Returns null when the
 * bridge path would escape the root, so a page can never point the watcher
 * at a file outside its preview folder.
 */
export function watchedFilePath(entry: { address: string; target?: { kind: string; root?: string } }, pagePath?: string): string | null {
  if (!pagePath || entry.target?.kind !== 'file' || !entry.target.root) return entry.address
  const root = entry.target.root.replace(/\/+$/, '')
  const relative = pagePath.split(/[?#]/)[0]!.replace(/^\/+/, '')
  let decoded: string
  try { decoded = decodeURIComponent(relative) } catch { return null }
  const parts = decoded.split('/').filter(part => part && part !== '.')
  if (parts.some(part => part === '..')) return null
  return parts.length ? `${root}/${parts.join('/')}` : entry.address
}

/** Coalesce a burst (an editor saving in several writes) into one call
 *  after the burst goes quiet. */
export function createDebounced(run: () => void, waitMs: number): { poke(): void; cancel(): void } {
  let timer: ReturnType<typeof setTimeout> | undefined
  return {
    poke() {
      clearTimeout(timer)
      timer = setTimeout(() => { timer = undefined; run() }, waitMs)
    },
    cancel() { clearTimeout(timer); timer = undefined },
  }
}
