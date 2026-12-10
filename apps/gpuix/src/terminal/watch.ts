// Terminal finish notices: the terminal counterpart of `shell/agentToasts.ts`.
// A long build in a plain terminal used to finish in silence; now a program
// that exits, or sustained output that goes quiet, earns the same treatment
// an agent turn gets: a system notification while Koko is in the background,
// a toast while it is up, and a dot on the terminal's tab until it is viewed.
//
// The daemon streams a terminal's output only to connections subscribed to
// it, and keeps one subscription per terminal per connection. A mounted
// `Screen` owns that subscription, so this watcher subscribes only to
// terminals no screen is showing and hears the rest through the screen's own
// subscription (client notifications fan out locally). When a screen
// unmounts, the watcher takes the subscription back so the terminal stays
// audible from its tab.
//
// Notices carry the terminal's name and outcome only, never output. They are
// gated by their own setting (`terminal_notifications`), independent of the
// agent-activity switch, and never fire for a terminal the user is looking
// at or closed themselves.
import type { Settings, TerminalExitedNotification, TerminalInfo, TerminalOutputNotification } from '../../../../packages/koko-client/src/types.ts'
import { openThread } from '../nav/history.ts'
import { getNav, subscribeNav } from '../nav/store.ts'
import { notifications } from '../native/notifications.ts'
import { isWindowVisible, onWindowVisibility } from '../native/visibility.ts'
import { environmentKey } from '../shell/environment.ts'
import { toast } from '../shell/toasts.tsx'
import { isWindowFocused } from '../shell/window.ts'
import { getGroups, getMemory, groupsOfThread, subscribeTabs } from '../split/store.ts'
import { getClient, getState, subscribe, threadClient } from '../state.ts'
import { clientFor } from '../machines/index.ts'
import { tabKey, type Tab } from '../tabs/model.ts'
import { openTab } from '../tabs/open.ts'
import {
  clearTerminalAttention, isTerminalScreened, markTerminalAttention, subscribeScreenedTerminals,
  terminalActivity, terminalAttentionOf, terminalNoticeBody, type TerminalNotice,
} from './activity.ts'
import { terminalTabLabel } from './title.ts'

const DONE_MS = 6000
const TICK_MS = 1000

interface KnownTerminal {
  id: string
  threadId: string
  machineId?: string
  /** The name a notice carries: the tab's label, else the daemon's title. */
  name: string
  alive: boolean
}

type Client = NonNullable<ReturnType<typeof getClient>>

let started = false
let owner: ReturnType<typeof getClient> = null
let stops: (() => void)[] = []

/** Follow every terminal this window can see. Called once by the app shell, beside `startAgentToasts`. */
export function startTerminalWatch() {
  const client = getClient()
  if (!client) return
  if (started && owner === client) return
  for (const stop of stops) stop()
  stops = []
  owner = client
  started = true

  const known = new Map<string, KnownTerminal>()
  /** Clients already carrying this watcher's notification listeners. */
  const listening = new Set<Client>()
  /** Terminals this watcher itself subscribed to, per client. */
  const subscribed = new Map<Client, Set<string>>()
  const targets = new Map<string, { environment: string; terminalId: string }>()
  /** The toast a marked terminal still has up, so viewing it can take the toast down too. */
  const toasts = new Map<string, string>()
  let seq = 0
  let enabled = true
  let tick: ReturnType<typeof setInterval> | null = null
  let viewWatch: ReturnType<typeof setInterval> | null = null

  const clientOf = (record: KnownTerminal): Client | null => {
    try { return record.machineId ? clientFor(record.machineId) : threadClient(record.threadId) } catch { return null }
  }

  const isViewing = (record: KnownTerminal): boolean => {
    const nav = getNav()
    if (nav.page !== 'home' || nav.settingsOpen || !isWindowVisible() || !isWindowFocused()) return false
    if (isTerminalScreened(record.id)) return true
    return groupsOfThread(record.threadId).some((leaf) => getGroups()[leaf]?.active === `terminal:${record.id}`)
  }

  const focusTerminal = (record: KnownTerminal) => {
    clearTerminalAttention(record.id)
    openThread(record.threadId)
    openTab(record.threadId, { kind: 'terminal', id: record.id, ...(record.machineId ? { machineId: record.machineId } : {}) }, { activate: true, focus: true })
  }

  const announce = (notice: TerminalNotice) => {
    const record = known.get(notice.terminalId)
    if (!record || !enabled) return
    if (isViewing(record)) { clearTerminalAttention(record.id); return }
    markTerminalAttention(record.id, notice.kind === 'quiet'
      ? { outcome: 'quiet', exitCode: null }
      : { outcome: notice.failed ? 'failed' : 'finished', exitCode: notice.exitCode })
    const title = record.name
    const body = terminalNoticeBody(notice)
    const id = `terminal:${record.id}:${++seq}`
    if (!isWindowFocused()) {
      targets.set(id, { environment: environmentKey(), terminalId: record.id })
      if (targets.size > 256) targets.delete(targets.keys().next().value!)
      void notifications.requestPermission().then((status) => {
        if (status === 'granted' && getClient() === client && enabled && !isWindowFocused()) {
          return notifications.post({ id, title, body, group: `terminal:${record.id}` }).then((posted) => {
            if (process.env.KOKO_DEBUG_NOTIFICATIONS) console.error('[notifications] posted', posted, id, title, body)
          })
        }
        if (process.env.KOKO_DEBUG_NOTIFICATIONS) console.error('[notifications] not posted', status)
      }).catch((error) => console.error('[notifications]', error))
    }
    toasts.set(record.id, id)
    toast(title, {
      id,
      description: body,
      duration: DONE_MS,
      action: { label: 'Open terminal', onClick: () => focusTerminal(record) },
    })
    ensureViewWatch()
  }

  // Window focus has no event here, so while a mark is up a short check watches
  // for the user coming back to the terminal (the agent toasts' pattern).
  const ensureViewWatch = () => {
    if (viewWatch) return
    viewWatch = setInterval(() => {
      clearViewed()
      if (viewWatch && ![...known.keys()].some((id) => terminalAttentionOf(id))) { clearInterval(viewWatch); viewWatch = null }
    }, TICK_MS)
  }

  const ensureTick = () => {
    if (tick || !terminalActivity.busy()) return
    tick = setInterval(() => {
      for (const notice of terminalActivity.checkQuiet(Date.now())) announce(notice)
      if (!terminalActivity.busy() && tick) { clearInterval(tick); tick = null }
    }, TICK_MS)
  }

  const listen = (c: Client) => {
    if (listening.has(c)) return
    listening.add(c)
    stops.push(c.onNotification('terminal.output', (params) => {
      const event = params as TerminalOutputNotification
      if (!known.has(event.terminal_id)) return
      terminalActivity.noteOutput(event.terminal_id, Date.now())
      ensureTick()
    }))
    stops.push(c.onNotification('terminal.exited', (params) => {
      const event = params as TerminalExitedNotification
      const record = known.get(event.terminal_id)
      if (!record) return
      record.alive = false
      subscribed.get(c)?.delete(event.terminal_id)
      const notice = terminalActivity.noteExit(event.terminal_id, event.exit_code ?? null, Date.now())
      if (notice) announce(notice)
    }))
    stops.push(c.onStatus((status) => {
      // Subscriptions live on the connection: a reconnect drops them all, and
      // a screen re-subscribes itself. Take back the ones no screen owns.
      if (status === 'open') { subscribed.delete(c); syncSubscriptions() }
    }))
  }

  const syncSubscriptions = () => {
    for (const record of known.values()) {
      if (!record.alive || isTerminalScreened(record.id)) continue
      const c = clientOf(record)
      if (!c || c.status !== 'open') continue
      listen(c)
      const mine = subscribed.get(c) ?? new Set<string>()
      subscribed.set(c, mine)
      if (mine.has(record.id)) continue
      mine.add(record.id)
      void c.call('terminals.subscribe', { terminal_id: record.id, replay: false }).then(async () => {
        // The program may have exited between discovery and subscribing; with
        // no replay that exit is never streamed, so ask the daemon directly.
        if (terminalActivity.hasExited(record.id)) return
        try {
          const { terminals } = await c.call('terminals.list', record.machineId ? {} : { thread_id: record.threadId })
          const info = terminals.find((t) => t.id === record.id)
          if (info && !info.alive) {
            record.alive = false
            mine.delete(record.id)
            const notice = terminalActivity.noteExit(record.id, info.exit_code ?? null, Date.now())
            if (notice) announce(notice)
          }
        } catch { /* the next discovery reconciles */ }
      }).catch(() => { mine.delete(record.id) })
    }
  }

  const nameOf = (tab: Tab & { kind: 'terminal' }, info?: TerminalInfo): string => {
    if (tab.cli) return tab.title || 'Terminal'
    return terminalTabLabel(tab.title ?? info?.title)
  }

  /** Rebuild the known set from the tab strips and each thread's terminal list. */
  const discover = async () => {
    const seen = new Set<string>()
    const upsert = (record: KnownTerminal) => {
      seen.add(record.id)
      const old = known.get(record.id)
      known.set(record.id, old ? { ...record, alive: old.alive && record.alive } : record)
    }
    const fromTabs = (threadId: string, tabs: Tab[]) => {
      for (const tab of tabs) {
        if (tab.kind !== 'terminal') continue
        upsert({ id: tab.id, threadId, ...(tab.machineId ? { machineId: tab.machineId } : {}), name: nameOf(tab), alive: !terminalActivity.hasExited(tab.id) })
      }
    }
    for (const group of Object.values(getGroups())) if (group.threadId) fromTabs(group.threadId, group.tabs)
    const threadIds = getState().threads.map((t) => t.id)
    for (const threadId of threadIds) {
      const memory = getMemory(threadId)
      if (memory) fromTabs(threadId, memory.tabs)
    }
    // Terminals without a tab (opened by the daemon, or remembered from the
    // old dock) still deserve their finish notice.
    const listed = new Set<string>()
    await Promise.all(threadIds.map(async (threadId) => {
      const c = threadClient(threadId)
      if (!c || c.status !== 'open') return
      try {
        const { terminals } = await c.call('terminals.list', { thread_id: threadId })
        listed.add(threadId)
        for (const info of terminals) {
          if (seen.has(info.id)) { const record = known.get(info.id); if (record) record.alive = info.alive; continue }
          upsert({ id: info.id, threadId, name: terminalTabLabel(info.title), alive: info.alive })
        }
      } catch { /* the thread's machine is away; the next discovery catches up */ }
    }))
    // A terminal no tab shows and its daemon no longer lists is gone (closed,
    // or its thread went away): stop following it, and take its mark with it.
    // A thread whose daemon could not be asked keeps its records until it can.
    for (const record of [...known.values()]) {
      if (seen.has(record.id)) continue
      if (!record.machineId && threadIds.includes(record.threadId) && !listed.has(record.threadId)) continue
      known.delete(record.id)
      terminalActivity.forget(record.id)
      clearTerminalAttention(record.id)
      toasts.delete(record.id)
      const c = clientOf(record)
      if (c && subscribed.get(c)?.delete(record.id)) void c.call('terminals.unsubscribe', { terminal_id: record.id }).catch(() => {})
    }
    syncSubscriptions()
    clearViewed()
  }

  const clearViewed = () => {
    for (const record of known.values()) {
      if (!isViewing(record) || !terminalAttentionOf(record.id)) continue
      clearTerminalAttention(record.id)
      // The outcome is on screen now; the notices that announced it have done their job.
      const up = toasts.get(record.id)
      if (up) { toast.dismiss(up); toasts.delete(record.id) }
      void notifications.dismiss(`terminal:${record.id}`)
    }
  }

  // Discovery asks every thread's daemon for its terminals, so it runs only
  // when the set of threads or terminal tabs actually changed.
  let discoveryQueued = false
  let signature = ''
  const queueDiscover = () => {
    const tabs: string[] = []
    for (const group of Object.values(getGroups())) for (const tab of group.tabs) if (tab.kind === 'terminal') tabs.push(tabKey(tab))
    const next = `${getState().threads.map((t) => t.id).join(',')}|${tabs.sort().join(',')}`
    if (next === signature) {
      // Only names may have moved (a shell retitles its tab per prompt): refresh those without asking any daemon.
      for (const group of Object.values(getGroups())) for (const tab of group.tabs) {
        if (tab.kind !== 'terminal') continue
        const record = known.get(tab.id)
        if (record) record.name = nameOf(tab)
      }
      return
    }
    signature = next
    if (discoveryQueued) return
    discoveryQueued = true
    void Promise.resolve().then(() => { discoveryQueued = false; return discover() }).catch(() => {})
  }

  const readSettings = (settings: Settings | undefined) => {
    if (settings) enabled = settings.terminal_notifications !== false
  }
  const loadSettings = () => void client.call('settings.get', {}).then(readSettings, () => {})
  stops.push(client.onNotification('settings.changed', (params) => readSettings((params as { settings?: Settings } | null)?.settings)))
  stops.push(client.onStatus((status) => { if (status === 'open') { loadSettings(); signature = ''; queueDiscover() } }))
  if (client.status === 'open') loadSettings()

  stops.push(notifications.onClick((id) => {
    // A click on a post older than the remembered ones reports its group, which names the terminal.
    const grouped = id.startsWith('terminal:') ? id.slice('terminal:'.length) : null
    const target = targets.get(id) ?? (grouped && known.has(grouped) ? { environment: environmentKey(), terminalId: grouped } : undefined)
    if (target?.environment !== environmentKey()) return
    const record = known.get(target.terminalId)
    if (record) focusTerminal(record)
  }))

  stops.push(subscribe(() => queueDiscover()))
  stops.push(subscribeTabs(() => { queueDiscover(); clearViewed() }))
  stops.push(subscribeNav(clearViewed))
  stops.push(subscribeScreenedTerminals(() => { syncSubscriptions(); clearViewed() }))
  stops.push(onWindowVisibility(() => clearViewed()))
  stops.push(() => { if (tick) clearInterval(tick); tick = null; if (viewWatch) clearInterval(viewWatch); viewWatch = null })
  queueDiscover()
}
