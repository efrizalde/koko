// The one-time What's new dialog after an update (#283).
//
// Exactly one dialog per version upgrade, none on first install, and a
// dismissal is permanent for that version. The notes are the bundled release
// history (`releaseHistory.ts`), so the dialog never touches the network.
//
// The version whose notes were last shown is an app-wide pref
// (`platform/prefs.ts`), shared by every environment window. It is claimed
// when the dialog opens, not when it closes: two windows racing at startup
// then show it once between them, and quitting with the dialog up cannot
// resurrect it next launch. Prefs are re-read from disk before the claim, so
// another window's claim is seen. When prefs cannot be read or written the
// dialog never shows — a dismissal that cannot be kept would repeat.
//
// First install is "no prefs at all": the version is recorded silently. An
// install that predates this feature has prefs but no marker; it counts as
// an upgrade and sees the current version's notes once. A downgrade shows
// nothing and never lowers the marker, so re-upgrading to a version already
// seen stays quiet. A dev build shows the newest bundled notes not newer
// than itself, claimed against the dev version so the stable release that
// follows still gets its own dialog.
//
// `KOKO_WHATS_NEW=force` shows the newest bundled notes for screenshots and
// checks, without claiming anything.
import { useSyncExternalStore } from 'react'
import { compareVersions } from '../shell/platform.ts'
import { desktopVersion } from '../shell/daemon.ts'
import { reloadPrefs, writePref } from './prefs.ts'
import { RELEASE_HISTORY, releaseEntryFor, type ReleaseEntry } from './releaseHistory.ts'

export const SEEN_KEY = 'koko.whatsNew.seenVersion'
export const FORCED = process.env.KOKO_WHATS_NEW === 'force'

/** What the decision needs from the app; tests pass their own. */
export interface WhatsNewDeps {
  /** Every app pref, read fresh from disk; throws when they cannot be read. */
  read: () => Record<string, unknown>
  /** Throws when the pref cannot be written. */
  write: (key: string, value: unknown) => void
  /** The running version; throws when this build has none. */
  version: () => string
  history: ReleaseEntry[]
}

const realDeps: WhatsNewDeps = {
  read: reloadPrefs,
  write: writePref,
  version: desktopVersion,
  history: RELEASE_HISTORY,
}

// Run before connecting. By the time the dialog checks, a newly created
// device ID can make an empty profile look like a pre-existing installation.
export function recordFirstInstall(deps: WhatsNewDeps = realDeps): void {
  if (FORCED) return
  try {
    if (Object.keys(deps.read()).length) return
    const version = deps.version()
    compareVersions(version, version)
    deps.write(SEEN_KEY, version)
  } catch {
    // Suppress the dialog when the first-install marker cannot be kept.
  }
  settled = true
}

export type WhatsNewDecision =
  | { show: ReleaseEntry; claim: string }
  | { show: null; record: string | null }

/**
 * Decide for one launch. Pure apart from the injected prefs: `record` is a
 * version to store silently (first install, or an upgrade with no bundled
 * notes), `claim` is stored as the dialog opens.
 */
export function decideWhatsNew(deps: WhatsNewDeps): WhatsNewDecision {
  let current: string
  try {
    current = deps.version()
    compareVersions(current, current)
  } catch {
    return { show: null, record: null }
  }
  let prefs: Record<string, unknown>
  try {
    prefs = deps.read()
  } catch {
    return { show: null, record: null }
  }
  const seen = typeof prefs[SEEN_KEY] === 'string' ? prefs[SEEN_KEY] : null
  if (seen !== null) {
    let order: number
    try { order = compareVersions(current, seen) } catch { return { show: null, record: null } }
    if (order <= 0) return { show: null, record: null }
  } else if (Object.keys(prefs).length === 0) {
    // First install: no dialog, and this version becomes the baseline.
    return { show: null, record: current }
  }
  const entry = releaseEntryFor(current, deps.history)
  if (!entry) return { show: null, record: current }
  // Notes no newer than what was already shown (a dev build between
  // releases, after the last stable dialog): record and stay quiet.
  if (seen !== null && compareVersions(entry.version, seen) <= 0) return { show: null, record: current }
  return { show: entry, claim: current }
}

let openEntry: ReleaseEntry | null = null
let settled = false
const listeners = new Set<() => void>()
const notify = () => { for (const listener of listeners) listener() }

/** The entry whose dialog is open, or null. */
export function useWhatsNew(): ReleaseEntry | null {
  return useSyncExternalStore(
    (listener) => { listeners.add(listener); return () => { listeners.delete(listener) } },
    () => openEntry,
  )
}

/**
 * Run the launch decision once per process. The surface calls this when the
 * shell is up (never over onboarding); later calls are no-ops.
 */
export function maybeShowWhatsNew(deps: WhatsNewDeps = realDeps): void {
  if (settled) return
  settled = true
  if (FORCED) {
    openEntry = deps.history[0] ?? null
    notify()
    return
  }
  const decision = decideWhatsNew(deps)
  try {
    if (decision.show) {
      deps.write(SEEN_KEY, decision.claim)
      openEntry = decision.show
      notify()
    } else if (decision.record !== null) {
      deps.write(SEEN_KEY, decision.record)
    }
  } catch {
    // The claim could not be kept, so the dialog must not show: it would
    // come back every launch.
    openEntry = null
  }
}

/** Close the dialog. The version was claimed when it opened, so this is permanent. */
export function dismissWhatsNew(): void {
  if (!openEntry) return
  openEntry = null
  notify()
}

/** Tests: a fresh app session. */
export function resetWhatsNewSession(): void {
  openEntry = null
  settled = false
}
