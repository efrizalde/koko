// The browser an agent has open in a chat: one feed per thread, shared by the corner view and the dock panel.
import { useEffect, useRef, useSyncExternalStore } from 'react'
import type { BrowserCommand, BrowserPicture, BrowserView, Settings, ThreadId } from '../../../../packages/koko-client/src/types.ts'
import { BrowserFeed, BrowserHands } from '../../../../packages/koko-client/src/browserLive.ts'
import { chooseTab, setDock } from '../dock/store.ts'
import { isWindowVisible, onWindowVisibility } from '../native/visibility.ts'
import { toastProblem } from '../problems/toast.ts'
import { onViewedScreen, viewedScreen } from '../screen/store.ts'
import { callThread, threadClientOrNull, threadSyncKey, useApp } from '../state.ts'

/** What the chat's machine says about its browser. `enabled` is that machine's setting, not this one's. */
export interface AgentBrowser { enabled: boolean; view: BrowserView | null }
const NONE: AgentBrowser = { enabled: false, view: null }

interface Entry {
  state: AgentBrowser
  feed: BrowserFeed
  hands: BrowserHands
  picture: BrowserPicture | null
  painters: Set<(picture: BrowserPicture) => void>
  /** Views that follow it now, with the picture size each needs. */
  followers: Map<object, number>
}
const entries = new Map<string, Entry>()
const listeners = new Set<() => void>()
const emit = () => { for (const listener of listeners) listener() }
const subscribe = (listener: () => void) => { listeners.add(listener); return () => { listeners.delete(listener) } }

function entryFor(threadId: ThreadId, machineId?: string): Entry {
  const key = threadSyncKey(threadId, machineId)
  const known = entries.get(key)
  if (known) return known
  const entry: Entry = {
    state: NONE,
    picture: null,
    painters: new Set(),
    followers: new Map(),
    feed: new BrowserFeed(
      params => callThread(threadId, 'browser.frame', { thread_id: threadId, ...params }, machineId),
      view => {
        if (!view) entry.picture = null
        entry.state = { ...entry.state, view }
        emit()
      },
      picture => {
        entry.picture = picture
        for (const paint of entry.painters) paint(picture)
      },
    ),
    hands: new BrowserHands(
      events => callThread(threadId, 'browser.input', { thread_id: threadId, events }, machineId),
      error => toastProblem(error, { action: 'use the browser' }),
    ),
  }
  entries.set(key, entry)
  return entry
}

function follow(entry: Entry) {
  entry.feed.size(Math.max(720, ...entry.followers.values()))
  entry.feed.show(entry.followers.size > 0 && isWindowVisible() && !viewedScreen())
}

/** The chat's browser as last seen. Following it is up to `useFollowBrowser`. */
export function useAgentBrowser(threadId: ThreadId | null, machineId?: string): AgentBrowser {
  return useSyncExternalStore(subscribe, () => (threadId && entries.get(threadSyncKey(threadId, machineId))?.state) || NONE)
}

/** The first of these chats that has a page open. */
export function useBrowsing(threadIds: readonly ThreadId[]): ThreadId | null {
  return useSyncExternalStore(subscribe, () => threadIds.find(id => (entries.get(threadSyncKey(id, undefined))?.state.view?.tabs.length ?? 0) > 0) ?? null)
}

/** Keep the setting of the thread's machine current, and learn once whether a quiet chat has a browser open. */
export function useBrowserSetting(threadId: ThreadId | null, machineId?: string) {
  const connected = useApp(s => s.status === 'open')
  useEffect(() => {
    const client = threadId ? threadClientOrNull(threadId, machineId) : null
    if (!threadId || !client || !connected) return
    const entry = entryFor(threadId, machineId)
    let alive = true, told = false
    const note = (settings: Settings) => {
      const enabled = settings.browser_use?.enabled ?? false
      if (enabled && !entry.state.enabled) void entry.feed.peek()
      if (enabled !== entry.state.enabled) { entry.state = { ...entry.state, enabled }; emit() }
    }
    const off = client.onNotification('settings.changed', payload => {
      const settings = (payload as { settings?: Settings }).settings
      if (settings) { told = true; note(settings) }
    })
    void client.call('settings.get', {}).then(settings => { if (alive && !told) note(settings) }).catch(() => {})
    return () => { alive = false; off() }
  }, [threadId, machineId, connected])
}

/** Follow the browser while mounted and `on`, with pictures of this longest edge. */
export function useFollowBrowser(threadId: ThreadId, machineId: string | undefined, on: boolean, edge: number) {
  const me = useRef({}).current
  useEffect(() => {
    const entry = entryFor(threadId, machineId)
    if (!on) return
    entry.followers.set(me, edge)
    follow(entry)
    const stops = [onWindowVisibility(() => follow(entry)), onViewedScreen(() => follow(entry))]
    return () => { for (const stop of stops) stop(); entry.followers.delete(me); follow(entry) }
  }, [threadId, machineId, on, edge])
}

/** Paint every new picture, starting with the one in hand. */
export function onBrowserPicture(threadId: ThreadId, machineId: string | undefined, paint: (picture: BrowserPicture) => void): () => void {
  const entry = entryFor(threadId, machineId)
  entry.painters.add(paint)
  if (entry.picture) paint(entry.picture)
  return () => { entry.painters.delete(paint) }
}

export const browserHands = (threadId: ThreadId, machineId?: string): BrowserHands => entryFor(threadId, machineId).hands

const DOING: Record<BrowserCommand['type'], string> = {
  take: 'take control of the browser', release: 'hand the browser back', stop: 'stop the browser', close: 'close the browser', tab: 'switch tabs', close_tab: 'close the tab',
  new_tab: 'open a tab', go: 'open that address', back: 'go back', forward: 'go forward', reload: 'reload the page', dialog: 'answer the page',
}
/** Run a command and show its answer at once. False, with the problem told, when it failed. */
export async function browserCommand(threadId: ThreadId, machineId: string | undefined, command: BrowserCommand): Promise<boolean> {
  try {
    entryFor(threadId, machineId).feed.take(await callThread(threadId, 'browser.command', { thread_id: threadId, command }, machineId))
    return true
  } catch (error) {
    toastProblem(error, { action: DOING[command.type], retry: () => void browserCommand(threadId, machineId, command) })
    return false
  }
}

/** Show the chat's browser in the dock. */
export function openAgentBrowser(threadId: ThreadId) {
  chooseTab(threadId, 'agent-browser')
  setDock(threadId, { open: true })
}
