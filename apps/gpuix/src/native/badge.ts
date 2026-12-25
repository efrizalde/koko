// OS badge count (#334): the app icon carries the number of threads needing
// attention, the glanceable version of the sidebar's attention list. The
// count itself comes from the shared attention model (`shell/osBadge.ts`
// reads `threadAttention.ts`); this module only puts a number on the icon.
//
// Per platform, because badge APIs differ:
// - macOS: `NSDockTile`'s badge label through the Objective-C runtime
//   (`objc.ts`), capped at "99+". No addon change needed.
// - Linux: the Unity launcher-entry signal (`com.canonical.Unity.
//   LauncherEntry.Update`), which Ubuntu Dock and KDE's task manager read;
//   desktops that ignore it show nothing. Sent with `gdbus`, falling back
//   to `dbus-send`; no session bus or tool means no badge, silently.
// - Windows: no numeric badge exists, and the taskbar overlay icon needs
//   an `ITaskbarList3` surface plus a window handle the addon does not
//   expose. Rather than a wrong or stale number, Windows shows nothing
//   until the addon grows that surface.
// Every failure degrades to "no badge": the in-app attention list is the
// source of truth either way.
import { spawnSync } from 'node:child_process'
import { appendFileSync } from 'node:fs'
import type { Pointer } from 'bun:ffi'
import { cls, cstr, getObjc, nsApp, sel, withPool } from './objc.ts'
import { NOTIFICATION_APP_ID } from './notifications.ts'

export type BadgeBackend = 'dock' | 'launcher' | 'none'

/** Which implementation serves a platform. */
export function chooseBadgeBackend(platform: NodeJS.Platform): BadgeBackend {
  if (platform === 'darwin') return 'dock'
  if (platform === 'linux') return 'launcher'
  return 'none'
}

/** The label for a count: null clears the badge, counts cap at 99+. */
export function badgeLabel(count: number): string | null {
  if (!Number.isFinite(count) || count <= 0) return null
  return count > 99 ? '99+' : String(Math.floor(count))
}

/** The numeric count a launcher badge carries: capped at 99, never negative. */
export const badgeCountValue = (count: number): number => Number.isFinite(count) ? Math.min(99, Math.max(0, Math.floor(count))) : 0

export interface BadgeCommand { command: string; args: string[] }

/**
 * The Linux launcher-entry updates for a count, best tool first. The app URI
 * is the desktop entry the Linux packaging installs (`dev.koko.gpuix`, the
 * same identity notifications post under); the object path only has to be
 * unique to this process.
 */
export function linuxBadgeCommands(count: number, pid: number): BadgeCommand[] {
  const value = badgeCountValue(count)
  const visible = value > 0
  const app = `application://${NOTIFICATION_APP_ID}.desktop`
  const path = `/com/canonical/unity/launcherentry/${pid}`
  return [
    {
      command: 'gdbus',
      args: ['emit', '--session', '--object-path', path, '--signal', 'com.canonical.Unity.LauncherEntry.Update', app, `{'count': <int64 ${value}>, 'count-visible': <${visible}>}`],
    },
    {
      command: 'dbus-send',
      args: ['--session', '--type=signal', path, 'com.canonical.Unity.LauncherEntry.Update', `string:${app}`, `dict:string:variant:count,int64:${value},count-visible,boolean:${visible}`],
    },
  ]
}

/** Runs one badge command; true when it exited cleanly. Injectable for tests. */
export type BadgeRunner = (command: string, args: string[]) => boolean

const runBadgeCommand: BadgeRunner = (command, args) => {
  try {
    const result = spawnSync(command, args, { timeout: 1500, stdio: 'ignore' })
    return result.status === 0
  } catch { return false }
}

/** The slice of the dock tile the macOS backend calls. Injectable for tests. */
export interface DockTileHost {
  /** Set the badge label, or clear it with null. False when the dock tile is not reachable yet. */
  setBadgeLabel(label: string | null): boolean
}

/**
 * The real dock tile, through the Objective-C runtime like `material.ts`.
 * `nsApp()` never creates the application (GPUI registers its own subclass),
 * so before the app exists this reports false and a later update retries.
 */
export function createDockTileHost(): DockTileHost {
  return {
    setBadgeLabel(label) {
      try {
        const app = nsApp()
        if (!app) return false
        const o = getObjc()
        return withPool(o, () => {
          const tile = o.msg(app, sel(o, 'dockTile')) as Pointer | null
          if (!tile) return false
          const text = label === null ? null : o.msgPtrArg(cls(o, 'NSString'), sel(o, 'stringWithUTF8String:'), cstr(label)) as Pointer | null
          if (label !== null && !text) return false
          o.msgSetPtr(tile, sel(o, 'setBadgeLabel:'), text as Pointer)
          return true
        })
      } catch { return false }
    },
  }
}

export interface BadgeBackendOptions {
  platform?: NodeJS.Platform
  dock?: DockTileHost
  run?: BadgeRunner
  pid?: number
}

/** One platform's badge, behind a single `set(count)`. Pure over its options: tests pass fakes. */
export function createBadgeBackend({ platform = process.platform, dock, run = runBadgeCommand, pid = process.pid }: BadgeBackendOptions = {}) {
  const kind = chooseBadgeBackend(platform)
  const tile = kind === 'dock' ? dock ?? createDockTileHost() : undefined
  return {
    kind,
    supported: kind !== 'none',
    /** Put `count` on the icon (0 clears). False when the platform could not take it; never throws. */
    set(count: number): boolean {
      try {
        if (kind === 'dock') return tile!.setBadgeLabel(badgeLabel(count))
        if (kind === 'launcher') return linuxBadgeCommands(count, pid).some(({ command, args }) => run(command, args))
        return false
      } catch { return false }
    },
  }
}

/**
 * Test seam for the on-screen checks, mirroring `KOKO_OPEN_LOG`: with
 * `KOKO_BADGE_LOG` set, badge updates append `badge <count>` to that file
 * instead of touching the icon, so a check can assert what Koko asked the
 * system to show on any OS.
 */
function recordBadge(count: number): boolean {
  const log = process.env.KOKO_BADGE_LOG
  if (!log) return false
  try { appendFileSync(log, `badge ${count}\n`) } catch { /* a check that cannot write its log fails on its own assertion */ }
  return true
}

const backend = createBadgeBackend()

/** The app's entry point: whether this platform can show a badge, and setting it. */
export const osBadge = {
  get supported(): boolean { return backend.supported },
  /**
   * Put `count` on the app icon (0 clears). Silent in the UI on failure,
   * but the caller learns whether the platform took the count, so a
   * refused update can resync later instead of reading as applied.
   */
  set(count: number): boolean {
    if (recordBadge(count)) return true
    return backend.set(count)
  },
}
