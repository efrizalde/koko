// Terminal finished/failed notifications (#115): follow every machine's
// `terminal.activity` reports (name and outcome only, never output), and
// announce a long command, an exited program, or sustained output gone
// quiet for a terminal that has a tab here, unless the reader is looking
// at it. The rules and thresholds live in `attention.ts`; this module is
// the wiring: which terminals have tabs, which one is on screen, the
// settings toggle, and delivery (system notification when the window is
// unfocused, a toast with an Open action otherwise, like agent toasts).
//
// A terminal with no tab here (a sign-in sheet, an agent's own run) never
// announces: there is nothing to focus, and its own surface already shows
// the outcome. A terminal the user closed never reports an exit at all
// (the daemon suppresses it), so closing a tab cannot announce itself.
import { TERMINAL_ACTIVITY_NOTIFICATION, type Settings, type TerminalActivityNotification } from '../../../../packages/koko-client/src/types.ts'
import { dockDocument, getDock, knownDockStates, setDock, subscribeDock, type DockTab } from '../dock/store.ts'
import { machineHub } from '../machines/index.ts'
import { notifications } from '../native/notifications.ts'
import { isWindowVisible } from '../native/visibility.ts'
import { openThread } from '../nav/history.ts'
import { getNav, subscribeNav } from '../nav/store.ts'
import { environmentKey } from '../shell/environment.ts'
import { toast } from '../shell/toasts.tsx'
import { isWindowFocused } from '../shell/window.ts'
import { getGroups, rememberedGroups, subscribeTabs } from '../split/store.ts'
import { getPane, getState, localClient } from '../state.ts'
import { tabKey, type Tab } from '../tabs/model.ts'
import { openTab, selectTab } from '../tabs/open.ts'
import { terminalAttention, terminalNoticeText, type TerminalNotice } from './attention.ts'
import { terminalTabLabel } from './title.ts'

type TerminalTab = Extract<Tab, { kind: 'terminal' }>

interface Known {
  terminalId: string
  threadId: string
  tab: TerminalTab
  /** The split leaf holding the tab, when it is on screen in a group. */
  leafId?: string
  /** The dock tab holding it, when it lives in the dock instead. */
  dockTab?: DockTab
  name: string
}

const machineName = (machineId?: string) =>
  machineId ? machineHub().set.connection(machineId)?.record.name : undefined

function nameOf(tab: TerminalTab): string {
  if (tab.cli) return tab.title || 'Terminal'
  return terminalTabLabel(tab.title, machineName(tab.machineId))
}

/** Every terminal with a tab in this window: split groups, remembered
 * groups of off-screen threads, and loaded dock states. */
function knownTerminals(): Map<string, Known> {
  const known = new Map<string, Known>()
  const add = (threadId: string, tab: Tab, leafId?: string, dockTab?: DockTab) => {
    if (tab.kind !== 'terminal' || known.has(tab.id)) return
    known.set(tab.id, { terminalId: tab.id, threadId, tab, leafId, dockTab, name: nameOf(tab) })
  }
  for (const [leafId, group] of Object.entries(getGroups())) {
    if (group.threadId) for (const tab of group.tabs) add(group.threadId, tab, leafId)
  }
  for (const [threadId, group] of rememberedGroups()) {
    for (const tab of group.tabs) add(threadId, tab)
  }
  for (const dock of knownDockStates()) {
    for (const dockTab of dock.tabs) {
      const doc = dockDocument(dockTab)
      // The dock state does not name its thread; the selected thread's dock
      // is read directly below, and an activity report names its thread.
      if (doc?.kind === 'terminal' && !known.has(doc.id)) {
        known.set(doc.id, { terminalId: doc.id, threadId: '', tab: doc, dockTab, name: nameOf(doc) })
      }
    }
  }
  const selected = getState().selectedId
  if (selected) {
    for (const dockTab of getDock(selected).tabs) {
      const doc = dockDocument(dockTab)
      if (doc?.kind === 'terminal') {
        const existing = known.get(doc.id)
        if (existing && !existing.threadId) { existing.threadId = selected; existing.dockTab = dockTab }
        else add(selected, doc, undefined, dockTab)
      }
    }
  }
  return known
}

/** Terminal ids the reader is looking at right now: the active tab of a
 * group showing its thread, or the open dock's active tab, on the home
 * page with the window visible and focused. */
function viewingTerminals(known: Map<string, Known>): Set<string> {
  const viewing = new Set<string>()
  const nav = getNav()
  if (nav.page !== 'home' || nav.settingsOpen || !isWindowVisible() || !isWindowFocused()) return viewing
  for (const [leafId, group] of Object.entries(getGroups())) {
    if (!group.threadId || getPane(leafId)?.selectedId !== group.threadId) continue
    const tab = group.tabs.find((t) => tabKey(t) === group.active)
    if (tab?.kind === 'terminal') viewing.add(tab.id)
  }
  const selected = getState().selectedId
  if (selected) {
    const dock = getDock(selected)
    const doc = dock.open ? dockDocument(dock.tab) : null
    if (doc?.kind === 'terminal') viewing.add(doc.id)
  }
  for (const id of [...viewing]) if (!known.has(id)) viewing.delete(id)
  return viewing
}

let owner: ReturnType<typeof localClient> = null
let stops: (() => void)[] = []

/** Follow terminal activity on every machine. Called once by the app shell,
 * next to `startAgentToasts`; safe to call again after a reconnect. */
export function startTerminalNotifications() {
  const client = localClient()
  if (owner === client && stops.length) return
  for (const stop of stops) stop()
  stops = []
  owner = client
  let enabled = true
  let seq = 0
  const targets = new Map<string, { environment: string; known: Known }>()

  const focus = (known: Known) => {
    if (!known.threadId) return
    openThread(known.threadId)
    if (known.dockTab) {
      setDock(known.threadId, { open: true, tab: known.dockTab })
    } else if (known.leafId && getGroups()[known.leafId]?.threadId === known.threadId) {
      selectTab(known.leafId, tabKey(known.tab))
    } else {
      openTab(known.threadId, known.tab)
    }
    terminalAttention.viewed(known.terminalId)
  }

  const deliver = (notice: TerminalNotice, known: Known) => {
    // The marker is passive and stays even with notifications off; only
    // the announcement is gated by the toggle.
    if (!enabled) return
    const { title, body } = terminalNoticeText(notice, known.name)
    const id = `terminal:${known.terminalId}:${++seq}`
    if (!isWindowFocused()) {
      targets.set(id, { environment: environmentKey(), known })
      if (targets.size > 256) targets.delete(targets.keys().next().value!)
      void notifications.requestPermission().then((status) => {
        if (status === 'granted' && enabled && !isWindowFocused()) {
          return notifications.post({ id, title, body, group: `terminal:${known.terminalId}` })
        }
      }).catch((error) => console.error('[notifications]', error))
    }
    toast(title, {
      id,
      description: body,
      duration: 6000,
      action: { label: 'Open terminal', onClick: () => focus(known) },
    })
  }

  const announce = (notice: TerminalNotice | null, known: Known) => {
    if (!notice) return
    if (viewingTerminals(knownTerminals()).has(known.terminalId)) {
      // Looking at it already: the terminal itself shows the outcome.
      terminalAttention.viewed(known.terminalId)
      return
    }
    deliver(notice, known)
  }

  const onActivity = (params: unknown) => {
    const activity = params as TerminalActivityNotification
    if (!activity?.terminal_id) return
    const known = knownTerminals().get(activity.terminal_id)
    if (!known) return
    // A dock terminal found without its thread takes it from the report.
    if (!known.threadId && activity.thread_id) known.threadId = activity.thread_id
    if (known.name === 'Terminal' && activity.title) known.name = terminalTabLabel(activity.title, machineName(known.tab.machineId))
    const now = Date.now()
    switch (activity.kind) {
      case 'output':
        terminalAttention.output(known.terminalId, activity.output_bytes ?? 0, now)
        break
      case 'command_finished':
        announce(terminalAttention.commandFinished(known.terminalId, activity.exit_code ?? null, activity.duration_ms ?? 0), known)
        break
      case 'exited':
        announce(terminalAttention.exited(known.terminalId, activity.exit_code ?? null), known)
        break
    }
  }

  // Every machine the app talks to, as machines come and go.
  const hub = machineHub()
  const subs = new Map<string, () => void>()
  const syncMachines = () => {
    const ids = new Set(hub.connections().map((connection) => connection.record.machineId))
    for (const [id, stop] of subs) if (!ids.has(id)) { stop(); subs.delete(id) }
    for (const id of ids) {
      if (!subs.has(id)) subs.set(id, hub.set.handleFor(id).onNotification(TERMINAL_ACTIVITY_NOTIFICATION, onActivity))
    }
  }
  syncMachines()
  stops.push(hub.onMachinesChanged(syncMachines))
  stops.push(() => { for (const stop of subs.values()) stop(); subs.clear() })

  // The toggle is a shared setting; the local daemon's copy governs here.
  const readSettings = (settings: Settings | undefined) => {
    if (settings) enabled = settings.terminal_notifications !== false
  }
  const loadSettings = () => void client?.call('settings.get', {}).then(readSettings, () => {})
  if (client) {
    stops.push(client.onNotification('settings.changed', (params) => readSettings((params as { settings?: Settings } | null)?.settings)))
    stops.push(client.onStatus((status) => { if (status === 'open') loadSettings() }))
    if (client.status === 'open') loadSettings()
  }

  stops.push(notifications.onClick((id) => {
    const target = targets.get(id)
    // Never focus a terminal from before an environment switch.
    if (target?.environment === environmentKey()) focus(target.known)
  }))

  // Viewing clears markers; closing tabs forgets them. The one-second tick
  // is the quiet check and the backstop for focus changes with no event.
  const settle = () => {
    const known = knownTerminals()
    terminalAttention.retain(new Set(known.keys()))
    for (const id of viewingTerminals(known)) terminalAttention.viewed(id)
  }
  const tick = () => {
    const known = knownTerminals()
    terminalAttention.retain(new Set(known.keys()))
    for (const notice of terminalAttention.tick(Date.now(), viewingTerminals(known))) {
      const target = known.get(notice.key)
      if (target) deliver(notice, target)
    }
    settle()
  }
  stops.push(subscribeTabs(settle))
  stops.push(subscribeDock(settle))
  stops.push(subscribeNav(settle))
  const timer = setInterval(tick, 1000)
  stops.push(() => clearInterval(timer))
}
