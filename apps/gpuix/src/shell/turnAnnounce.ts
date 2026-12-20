// Spoken turn status for screen readers. A live region is silent without a
// reader, so the default is status only and no reader detection is needed:
// sighted users never hear it, reader users can turn it down or off in
// Settings, Notifications. The level is a per-device preference
// (`platform/prefs.ts`), like the badge count.
//
// What each level promises is in `turnAnnounceModel.ts`.
import { useSyncExternalStore } from 'react'
import { isSnoozed } from '../../../../packages/koko-client/src/snooze.ts'
import { onLiveEvent } from '../nav/live.ts'
import { readPref, writePref } from '../platform/prefs.ts'
import { getPane, getPaneIds, getState } from '../state.ts'
import { normalizeSpokenStatusLevel, TurnAnnouncer, type SpokenStatusLevel } from './turnAnnounceModel.ts'

export { normalizeSpokenStatusLevel, TurnAnnouncer, type AnnounceContext, type SpokenStatusLevel } from './turnAnnounceModel.ts'

const KEY = 'spokenStatus.level'

const PIN = process.env.KOKO_SPOKEN_STATUS !== undefined ? normalizeSpokenStatusLevel(process.env.KOKO_SPOKEN_STATUS) : null
let level: SpokenStatusLevel = PIN ?? normalizeSpokenStatusLevel(readPref<unknown>(KEY, 'status'))
const levelListeners = new Set<() => void>()

export const spokenStatusLevel = (): SpokenStatusLevel => level
export function setSpokenStatusLevel(next: SpokenStatusLevel) {
  if (PIN === null) writePref(KEY, next)
  if (next === level) return
  level = next
  for (const listener of [...levelListeners]) listener()
}
export function useSpokenStatusLevel(): SpokenStatusLevel {
  return useSyncExternalStore(
    (listener) => { levelListeners.add(listener); return () => { levelListeners.delete(listener) } },
    () => level,
  )
}

// The one live region's text (`TurnAnnouncer.tsx`). The counter makes the
// same line twice in a row speak again.
let announcement = { message: '', n: 0 }
const announcementListeners = new Set<() => void>()
export function useTurnAnnouncement(): string {
  return useSyncExternalStore(
    (listener) => { announcementListeners.add(listener); return () => { announcementListeners.delete(listener) } },
    () => announcement.message,
  )
}
function speak(message: string) {
  announcement = { message, n: announcement.n + 1 }
  for (const listener of [...announcementListeners]) listener()
}

/** How long steps must stay quiet before the latest one speaks. */
export const STEP_QUIET_MS = 1500

let started = false
/** Follow live thread events into the live region. Called once by the app shell, next to `startOsBadge`. */
export function startTurnAnnouncer() {
  if (started) return
  started = true
  const announcer = new TurnAnnouncer(spokenStatusLevel)
  const startedAt = Date.now()
  let stepTimer: ReturnType<typeof setTimeout> | null = null
  const armStep = () => {
    if (stepTimer) clearTimeout(stepTimer)
    stepTimer = setTimeout(() => {
      stepTimer = null
      const step = announcer.flushStep()
      if (step) speak(step)
    }, STEP_QUIET_MS)
  }
  onLiveEvent((event) => {
    // Replayed history never speaks.
    if (Date.parse(event.at) < startedAt) return
    const thread = getState().threads.find((t) => t.id === event.thread_id)
    if (!thread) return
    const onScreen = getState().selectedId === thread.id || getPaneIds().some((paneId) => getPane(paneId)?.selectedId === thread.id)
    const lines = announcer.handle(event, {
      title: thread.title,
      background: !onScreen,
      silenced: thread.status === 'archived' || isSnoozed(thread),
    })
    if (lines.length) speak(lines.join(' '))
    if (event.kind === 'tool_call_started') armStep()
    else if (stepTimer && event.kind !== 'assistant_message_completed') { clearTimeout(stepTimer); stepTimer = null }
  })
}
