// Proactive panels (#262): an opt-in device setting that opens the panel a finished turn points at. A turn that changed files
// adds its diff tab, a turn that created or pushed to a pull request adds that pull request's tab, and a subagent starting
// opens the Agents panel. Tabs are added beside the chat (never activated over it) and nothing takes keyboard focus, so the
// composer keeps it. Each offer opens once per thread (`proactiveOffers.ts`): a closed one stays closed across revisits and
// restarts until something genuinely new arrives. Off by default; turning it on affects only later events.
import { useSyncExternalStore } from 'react'
import type { ThreadEvent } from '../../../../packages/koko-client/src/types.ts'
import { readPref, writePref } from '../platform/prefs.ts'
import { load, save } from '../shell/persist.ts'
import { getState } from '../state.ts'
import { onLiveEvent } from '../nav/live.ts'
import { openTab } from '../tabs/open.ts'
import { knownPullTarget } from '../pulls/OpenPullRequest.tsx'
import { chooseTab, setDock } from './store.ts'
import { OfferRecords, normalizeProactiveSetting, offerFor, type ProactiveOffer } from './proactiveOffers.ts'

const SETTING = 'panels.proactive'
const RECORDS = 'koko.proactive.offers'

let setting = normalizeProactiveSetting(readPref<unknown>(SETTING, undefined))
const listeners = new Set<() => void>()
let records: OfferRecords | null = null
const offers = () => (records ??= OfferRecords.restore(load(RECORDS, [])))

export function useProactivePanels(): boolean {
  return useSyncExternalStore(
    (listener) => { listeners.add(listener); return () => { listeners.delete(listener) } },
    () => setting.enabled,
  )
}

/** Turn proactive panels on (from now) or off. */
export function setProactivePanels(next: boolean) {
  if (next === setting.enabled) return
  setting = next ? { enabled: true, since: Date.now() } : { enabled: false }
  writePref(SETTING, setting)
  for (const listener of listeners) listener()
}

/** A live event of this machine's threads (`nav/live.ts`). Top-level threads only: a subagent's own events reach its parent. */
let stopTap: (() => void) | null = null

/** Follow local thread events. Called once by the app shell with the other live feeds (`startAgentToasts`). */
export function startProactivePanels() {
  if (stopTap) return
  stopTap = onLiveEvent(noteProactiveEvent)
}

export function noteProactiveEvent(event: ThreadEvent) {
  if (event.kind === 'thread_archived') {
    if (records?.toJSON().some(([id]) => id === event.thread_id)) { offers().forget(event.thread_id); persist() }
    return
  }
  if (!setting.enabled) return
  const offer = offerFor(event, setting.since)
  if (!offer) return
  const thread = getState().threads.find((t) => t.id === event.thread_id && !t.machineId)
  if (!thread || thread.parent_thread_id || thread.status === 'archived') return
  if (!offers().claim(thread.id, offer.key)) return
  persist()
  void open(thread.id, offer)
}

function persist() {
  save(RECORDS, offers().toJSON())
}

async function open(threadId: string, offer: ProactiveOffer) {
  // `activate: false` adds the tab beside the chat; `focus: false` leaves the composer focused.
  const quiet = { activate: false, focus: false }
  switch (offer.kind) {
    case 'diff':
      openTab(threadId, { kind: 'diff' }, quiet)
      return
    case 'pr': {
      const target = await knownPullTarget(offer.url).catch(() => null)
      // A pull request of a repository no project here knows has no tab to open.
      if (target) openTab(threadId, { kind: 'pr', ...target }, quiet)
      return
    }
    case 'agents':
      chooseTab(threadId, 'agents')
      setDock(threadId, { open: true })
      return
  }
}
