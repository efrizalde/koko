// The machine network's intro (ADE-86): the network is off until the user turns it on, so the first time this device reaches a
// daemon that has it, off, a short dialog says what it is and offers to turn it on. Either answer is remembered for this user
// (a small file in the client config dir, like `notice.ts`), so it never comes back by itself; Settings → Machines reopens it.
// It waits for the first-run onboarding to end and never shows while the network is already on.
import { mkdirSync, readFileSync, renameSync, writeFileSync } from 'node:fs'
import path from 'node:path'
import type { NetworkStatus, TailscaleState } from '../../../../packages/koko-client/src/types.ts'
import { writeAllowed } from '../shell/persist.ts'
import { createStore } from '../onboarding/store.ts'

export const INTRO_FILE = 'network-intro.json'

/** How the intro was answered: turned on from it, "Not now", or the network was already on when it would have shown. */
export type IntroChoice = 'on' | 'later' | 'already-on'

export interface IntroInput {
  /** This user answered it before. */
  decided: boolean
  /** The daemon's `network.status`: `null` until it answers, `false` when it has no network. */
  status: Pick<NetworkStatus, 'enabled'> | null | false
  /** The first-run flow is on screen or handing off. */
  onboarding: boolean
}
/** What to do now: show it, remember that the network was on already, wait for a later look, or nothing ever. */
export type IntroAction = 'show' | 'record-on' | 'wait' | 'none'

export function introAction({ decided, status, onboarding }: IntroInput): IntroAction {
  if (decided) return 'none'
  // An older daemon without the network: nothing to turn on yet. Asked again after an update.
  if (status === false) return 'none'
  if (status === null) return 'wait'
  if (status.enabled) return 'record-on'
  return onboarding ? 'wait' : 'show'
}

export function introChoice(dir: string): IntroChoice | null {
  try {
    const choice = (JSON.parse(readFileSync(path.join(dir, INTRO_FILE), 'utf8')) as { choice?: string }).choice
    return choice === 'on' || choice === 'later' || choice === 'already-on' ? choice : null
  } catch { return null }
}

export function recordIntroChoice(dir: string, choice: IntroChoice) {
  const file = path.join(dir, INTRO_FILE)
  if (!writeAllowed(file)) return
  try {
    mkdirSync(dir, { recursive: true, mode: 0o700 })
    const temp = `${file}.${process.pid}.tmp`
    writeFileSync(temp, JSON.stringify({ choice, at: new Date().toISOString() }), { mode: 0o600 })
    renameSync(temp, file)
  } catch { /* a read-only config folder only means it is offered again next time */ }
}

// Older daemons sent only a sentence, sometimes with installed=true even for a missing CLI.
export function tailscaleNote(state: TailscaleState | undefined, failed = false) {
  if (failed) return 'failed'
  if (!state) return 'checking'
  if (!state.installed) return 'missing'
  if (state.running) return 'connected'
  if (state.issue) return state.issue
  switch (state.detail) {
    case 'Tailscale is not installed on this machine': return 'missing'
    case 'Tailscale needs you to sign in': return 'sign_in'
    case 'Tailscale is NeedsMachineAuth': return 'approval'
    case 'Tailscale is turned off': return 'stopped'
    case 'Tailscale is Starting': return 'starting'
    case 'Tailscale is Running': return 'offline'
    case 'Tailscale did not answer': return 'unresponsive'
    default: return 'unknown'
  }
}

export const tailscaleGuide = {
  failed: { title: 'Couldn’t check Tailscale', action: 'Check that Koko is connected and try again.' },
  checking: { title: 'Checking Tailscale on this computer…', action: 'Tailscale lets Koko find your other computers over a private connection.' },
  missing: { title: 'Koko couldn’t find Tailscale', action: 'Download and install Tailscale on this computer. Open it and sign in to create a private connection between your computers.' },
  unresponsive: { title: 'Tailscale isn’t responding', action: 'Open Tailscale on this computer. If it’s already open, quit and reopen it, then check again.' },
  stopped: { title: 'Tailscale is installed but turned off', action: 'Open Tailscale on this computer and choose Connect.' },
  sign_in: { title: 'Sign in to Tailscale', action: 'Open Tailscale and sign in with the same account you use on your other computers.' },
  approval: { title: 'This computer needs approval', action: 'Ask your Tailscale administrator to approve this computer. If you manage the network, approve it in the Tailscale admin console.' },
  starting: { title: 'Tailscale is starting', action: 'Give it a moment to connect. If it stays here, reopen Tailscale and check your internet connection.' },
  offline: { title: 'Tailscale is offline', action: 'Check your internet connection, then reopen Tailscale.' },
  unknown: { title: 'Tailscale is installed but isn’t ready', action: 'Open Tailscale and check that you’re signed in and connected. If it’s still starting, wait a moment and check again.' },
  connected: { title: 'Tailscale is connected', action: 'Install Tailscale and sign in with the same account. Open Koko and turn on the network in Settings → Machines.' },
} satisfies Record<ReturnType<typeof tailscaleNote>, { title: string; action: string }>

/** `intro`: what it is and Turn on. `on`: it is on, and what happens next. */
export type IntroStep = 'intro' | 'on'
interface IntroState {
  open: boolean
  step: IntroStep
  /** Opened from Settings → Machines ("What is this?"): closing it records nothing. */
  fromSettings: boolean
}
export const intro = createStore<IntroState>({ open: false, step: 'intro', fromSettings: false })
export const useIntro = intro.use

export const openIntro = (fromSettings: boolean, step: IntroStep = 'intro') => intro.set({ open: true, step, fromSettings })
export const closeIntro = () => intro.set({ open: false })
