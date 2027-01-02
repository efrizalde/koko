import { useEffect, useSyncExternalStore } from 'react'
import { failure, type Failure } from '../problems/Line.tsx'
import { toastProblem } from '../problems/toast.ts'
import type { ProviderKind, Settings } from '../../../../packages/koko-client/src/types.ts'
import { changedSharedFields } from '../../../../packages/koko-client/src/sharedState.ts'
import { getClient, useApp } from '../state.ts'
import { shareSettings } from './shared.ts'

let state: { settings: Settings | null; error: Failure | null; readError: Failure | null; saving: boolean } = { settings: null, error: null, readError: null, saving: false }
const listeners = new Set<() => void>()
const subscribe = (listener: () => void) => { listeners.add(listener); return () => { listeners.delete(listener) } }
const emit = (patch: Partial<typeof state>) => { state = { ...state, ...patch }; for (const listener of listeners) listener() }
let revision = 0
export const latestSettings = () => state.settings
export const latestError = () => state.error
export const latestReadError = () => state.readError

/** The last document the daemon confirmed; the page shows it plus the writes still in flight. */
let confirmed: Settings | null = null
/** Writes waiting for the daemon, sent one after another. */
let inFlight = 0
let queue: Promise<void> = Promise.resolve()

/**
 * Optimistic and in order: the page shows the change at once and every control stays usable while it saves (a control
 * that went disabled mid-click lost focus, and the page moved). Each write sends the whole document as the page has it,
 * so changes made while an earlier one saves are included. A failure with nothing queued behind it goes back to the
 * last confirmed document, sets `error`, and toasts here, so a save from onboarding or a Pal pane is not silent until
 * Settings opens. A failure with a write queued behind it keeps the document: the queued write sends it again, and
 * only its outcome is shown.
 */
export function updateSettings(patch: Partial<Settings>): Promise<void> {
  const client = getClient()
  if (!client || !state.settings) return Promise.resolve()
  if (!inFlight) confirmed = state.settings
  inFlight++
  emit({ settings: { ...state.settings, ...patch }, saving: true, error: null })
  const write = queue.then(async () => {
    if (getClient() !== client) return
    const before = confirmed ?? state.settings!
    try {
      // With the document it was edited from, so account values another machine shared meanwhile stay.
      const saved = await client.call('settings.update', { settings: state.settings!, base: before })
      if (getClient() !== client) return
      revision++
      confirmed = saved
      // A later write already holds the newer document; the last one to land adopts the daemon's.
      if (inFlight === 1) emit({ settings: saved, error: null })
      // A shared field also goes to the other machines (a queued change waits for an offline one); per-machine fields stay here.
      void shareSettings(changedSharedFields(before, saved))
    } catch (error) {
      if (getClient() !== client || inFlight > 1) return
      emit({ settings: confirmed, error: failure('save the settings', error) })
      toastProblem(error, { action: 'save the settings', id: 'settings-save' })
    }
  }).finally(() => { inFlight--; if (getClient() === client && !inFlight) emit({ saving: false }) })
  queue = write
  return write
}

export function setProviderEnabled(kind: ProviderKind, enabled: boolean) {
  const disabled = latestSettings()?.disabled_providers
  if (!disabled || enabled === !disabled.includes(kind)) return Promise.resolve()
  return updateSettings({ disabled_providers: enabled ? disabled.filter((item) => item !== kind) : [...disabled, kind] })
}

/** Adopt a settings document the daemon just returned (another surface changed it). */
export function setSettings(settings: Settings) { revision++; emit({ settings, error: null, readError: null }) }

/** Read the daemon's settings again (a page whose values another surface may have changed, like "Always allow" on an approval). */
export async function refreshSettings() {
  const client = getClient()
  if (!client) return
  const at = revision
  try {
    const settings = await client.call('settings.get', {})
    if (getClient() === client && revision === at) emit({ settings, error: null, readError: null })
  } catch { /* the page keeps what it has */ }
}

/** Retry the initial settings read after a failure, clearing the error so skeletons show while waiting. */
export async function retrySettingsRead() {
  const client = getClient()
  if (!client) return
  emit({ readError: null })
  const at = revision
  try {
    const settings = await client.call('settings.get', {})
    if (getClient() === client && revision === at) emit({ settings, error: null, readError: null })
  } catch (error) {
    if (getClient() === client) emit({ readError: failure('read the settings', error) })
  }
}

export function useSettings() { return useSyncExternalStore(subscribe, () => state) }

/** Mounted only with Settings. Subscribe before the read, so late hydration cannot overwrite events. */
export function useSettingsConnection() {
  const status = useApp((s) => s.status)
  useEffect(() => {
    const client = getClient()
    if (!client || status !== 'open') return
    let live = true
    const at = revision
    emit({ readError: null })
    const off = client.onNotification('settings.changed', (params) => {
      const settings = (params as { settings?: Settings })?.settings
      if (!live || !settings) return
      revision++
      // Our own write echoes back before it resolves; while writes are in flight the page keeps its newer document.
      if (inFlight) confirmed = settings
      else emit({ settings, error: null, readError: null })
    })
    void client.call('settings.get', {}).then((settings) => {
      if (live && revision === at) emit({ settings, error: null, readError: null })
    }, (error) => { if (live) emit({ readError: failure('read the settings', error) }) })
    return () => { live = false; off() }
  }, [status])
}

