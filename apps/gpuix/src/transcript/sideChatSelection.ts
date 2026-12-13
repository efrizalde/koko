import { useSyncExternalStore } from 'react'
import type { Thread } from '../../../../packages/koko-client/src/types.ts'
import { makeQuote, type Quote } from '../composer/quotes.ts'
import { insertQuoteIntoComposer } from '../composer/store.ts'
import { chooseTab, finishSideChat, getDock, setDock, subscribeDock } from '../dock/store.ts'
import { subscribeNav } from '../nav/store.ts'
import { getGroup, subscribeTabs } from '../split/store.ts'
import { focusPane, getFocusedPaneId, getPane, subscribe } from '../state.ts'
import { CHAT } from '../tabs/model.ts'
import { hostLeaf, tabsInView } from '../tabs/open.ts'
import type { QuoteSelection } from './quoteSelection.ts'

export interface SideSelection {
  host: string
  ownerId: string
  machineId?: string
  generation: number
  quote: Quote
  targetId?: string
}

// One visible dock per window. Never persist a selection in the dock's saved tab list.
let pending: SideSelection | null = null
const listeners = new Set<() => void>()
const listen = (listener: () => void) => { listeners.add(listener); return () => { listeners.delete(listener) } }
const emit = () => { for (const listener of listeners) listener() }
let stops: (() => void)[] = []

export const sidePaneId = (host: string, ownerId: string, targetId: string) => `dock:${host}:${ownerId}:${targetId}`
export const getSideSelection = () => pending
export const useSideSelection = () => useSyncExternalStore(listen, getSideSelection)

export function cancelSideSelection(request: SideSelection) {
  if (pending !== request) return
  pending = null
  for (const stop of stops) stop()
  stops = []
  emit()
}

function sourceVisible(host: string, ownerId: string, machineId: string | undefined, generation: number) {
  const pane = getPane(host)
  return pane?.selectedId === ownerId && pane.open.thread?.id === ownerId && pane.machineId === machineId
    && pane.generation === generation && hostLeaf(host) === host && getGroup(host).active === CHAT && tabsInView()
}

function cancelIfHidden() {
  if (!pending) return
  const { host, ownerId, machineId, generation, targetId } = pending
  const dock = getDock(ownerId, machineId)
  const target = targetId ? getPane(sidePaneId(host, ownerId, targetId)) : undefined
  if (!dock.open || dock.tab !== (targetId ? `side:${targetId}` : 'side') || getFocusedPaneId() !== host
    || (target?.selectedId && (target.selectedId !== targetId || target.machineId !== machineId))
    || !sourceVisible(host, ownerId, machineId, generation)) cancelSideSelection(pending)
}

export function beginSideSelection(selection: QuoteSelection, instant = false) {
  const { paneId: host, threadId: ownerId, machineId, generation, text, seq, role } = selection
  if (generation === undefined || !sourceVisible(host, ownerId, machineId, generation)) return false
  const quote = makeQuote(crypto.randomUUID(), text, ownerId, seq, role)
  if (!quote) return false
  if (pending) cancelSideSelection(pending)
  focusPane(host)
  chooseTab(ownerId, 'side', instant)
  setDock(ownerId, { open: true }, machineId)
  pending = { host, ownerId, machineId, generation, quote }
  stops = [subscribe(cancelIfHidden), subscribeTabs(cancelIfHidden), subscribeDock(cancelIfHidden), subscribeNav(cancelIfHidden)]
  emit()
  return true
}

export function finishSelectedSideChat(request: SideSelection, fork: Thread) {
  if (pending !== request) return
  if (fork.id === request.ownerId || fork.forked_from?.thread_id !== request.ownerId) throw new Error('The new chat does not belong to this conversation.')
  pending = { ...request, targetId: fork.id }
  finishSideChat(request.ownerId, fork.id, request.machineId)
  emit()
}

export function attachSideSelection(request: SideSelection, paneId: string): boolean {
  const { host, ownerId, targetId, machineId, quote } = request
  if (pending !== request || !targetId || hostLeaf(paneId) !== host || paneId !== sidePaneId(host, ownerId, targetId)) return false
  const side = getPane(paneId)
  if (side?.selectedId !== targetId || side.machineId !== machineId || !side.open.loaded
    || side.open.thread?.id !== targetId || side.open.thread.forked_from?.thread_id !== ownerId) return false
  if (!insertQuoteIntoComposer(`thread:${targetId}`, { ...quote, destination: { threadId: targetId, machineId } }, paneId)) return false
  cancelSideSelection(request)
  return true
}
