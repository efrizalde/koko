import { usePaneAccess } from '../state.ts'
import { useGpuixRequired, type PublicInstance } from "@gpuix/react"
import { useEffect, useRef, useState, useSyncExternalStore } from "react"
import { observeElementBounds, type LayoutRect } from "../native/layout.ts"
import { webHost } from '../native/webview.ts'
import { useChatHidden } from '../tabs/hidden.ts'

const measurements = new Map<object, { priority: number; height: number; pane: string }>()
const cards = new Map<object, { rect: LayoutRect; pane: string }>()
const stacks = new Map<object, { rect: LayoutRect; pane: string }>()
/**
 * Where composer cards are on screen (window points), each grown to its pane's floating stack: the requests above it and
 * the gutter below, across the card's width. A live visual stays live under it: native pages are cut out of all of it
 * (`occludeStacks`; the card alone left a page showing through a request bar or the gutter, seen on Windows), and the
 * visual shows its picture there instead, under the glass.
 */
export const composerCardRects = (): LayoutRect[] => [...cards.values()].map(({ rect, pane }) => {
  const stack = [...stacks.values()].find(value => value.pane === pane)?.rect
  if (!stack) return rect
  const y = Math.min(rect.y, stack.y), bottom = Math.max(rect.y + rect.height, stack.y + stack.height)
  return { ...rect, y, height: bottom - y }
})
/** The occlusion layer of each pane's stack cut-out, by pane. */
const stackLayers = new Map<string, number>()
const stackSent = new Map<number, string>()
let nextStackLayer = 0
const occlude = (layer: number, rect: LayoutRect | null) => {
  const key = JSON.stringify(rect)
  if (stackSent.get(layer) === key) return
  stackSent.set(layer, key)
  webHost.occlusion(layer, rect, 0, 0, 1)
}
/** Cut native pages out of each pane's whole stack (card width, stack height); the card's own rounded cut stays too. */
function occludeStacks() {
  const panes = new Set<string>()
  for (const value of stacks.values()) panes.add(value.pane)
  for (const [pane, layer] of stackLayers) if (!panes.has(pane)) { occlude(layer, null); stackLayers.delete(pane); stackSent.delete(layer) }
  for (const pane of panes) {
    let card: LayoutRect | undefined
    for (const value of cards.values()) if (value.pane === pane) { card = value.rect; break }
    let stack: LayoutRect | undefined
    for (const value of stacks.values()) if (value.pane === pane) { stack = value.rect; break }
    let layer = stackLayers.get(pane)
    if (layer === undefined) { layer = -1_000_000 - ++nextStackLayer; stackLayers.set(pane, layer) }
    const union = card && stack ? (() => {
      const y = Math.min(card.y, stack.y), bottom = Math.max(card.y + card.height, stack.y + stack.height)
      return { ...card, y, height: bottom - y }
    })() : null
    occlude(layer, union)
  }
}
const listeners = new Set<() => void>()
const publishedHeights = new Map<string, number>()
function paneHeight(paneId: string): number {
  let priority = -1
  let max = 0
  for (const value of measurements.values()) {
    if (value.pane !== paneId) continue
    if (value.priority > priority) {
      priority = value.priority
      max = value.height
    } else if (value.priority === priority && value.height > max) {
      max = value.height
    }
  }
  return max
}
function publish() {
  occludeStacks()
  const activePanes = new Set<string>()
  for (const value of measurements.values()) activePanes.add(value.pane)
  let changed = false
  for (const [paneId] of publishedHeights) {
    if (!activePanes.has(paneId)) { publishedHeights.delete(paneId); changed = true }
  }
  for (const paneId of activePanes) {
    const next = paneHeight(paneId)
    if (publishedHeights.get(paneId) !== next) { publishedHeights.set(paneId, next); changed = true }
  }
  if (!changed) return
  for (const listener of listeners) listener()
}
const subscribe = (listener: () => void) => { listeners.add(listener); return () => { listeners.delete(listener) } }

/** Zero while unmounted. No polling and safe to consume before an editor exists. */
export function useComposerOverlayHeight(): number {
  const pane = usePaneAccess()
  return useSyncExternalStore(subscribe, () => paneHeight(pane.id))
}

/** Attach to the card (priority 0) or complete floating stack (priority 1).
 * The complete stack includes requests, subagent bars and its bottom gutter.
 * Native observers require an existing node, so the producer owns the observer.
 */
export function useMeasureComposerOverlay(priority = 0) {
  const pane = usePaneAccess()
  const renderer = useGpuixRequired()
  const owner = useRef({})
  const [node, setNode] = useState<PublicInstance | null>(null)
  // A chat kept mounted under a document tab is invisible: its card must not cut a hole in that tab's web page.
  const hidden = useChatHidden()
  useEffect(() => {
    if (!node || pane.frozen) return
    const key = owner.current
    const stop = observeElementBounds(renderer, node.id, event => {
      const shown = hidden ? null : event.clippedRect
      if (priority === 0) webHost.occlusion(-node.id, shown, 24, 0, 1)
      const floating = priority === 0 ? cards : stacks
      if (shown) floating.set(key, { rect: shown, pane: pane.id }); else floating.delete(key)
      if (event.rect) measurements.set(key, { priority, height: event.rect.height, pane: pane.id })
      else measurements.delete(key)
      publish()
    })
    return () => { stop(); if (priority === 0) webHost.occlusion(-node.id, null); cards.delete(key); stacks.delete(key); measurements.delete(key); publish() }
  }, [renderer, node, priority, pane, hidden])
  return setNode
}
