import { createContext, useContext, useLayoutEffect, useState } from 'react'
import { useGpuixRequired, type PublicInstance } from '@gpuix/react'
import { useChatHidden } from '../tabs/hidden.ts'
import { observeElementBounds } from './layout.ts'
import { PATCHED_NATIVE } from './local-build.ts'
import { occlusionOrder, type OcclusionBand } from './occlusion-order.ts'
import { webHost } from './webview.ts'

export type { OcclusionBand }

// Child web surfaces in a modal belong above that modal's backing, while
// ordinary document surfaces are cut out beneath every GPUI popup. The value
// is the containing layer's occlusion order (`occlusion-order.ts`).
export const WebLayer = createContext(0)
export const useWebLayer = () => useContext(WebLayer)
let nextLayer = 0
export function useWebOcclusion(testId?: string, radius = 0, dim = 0, inputOnly = false, band: OcclusionBand = 'dialog', active = true) {
  const renderer = useGpuixRequired()
  const hidden = useChatHidden()
  const [sequence] = useState(() => ++nextLayer)
  const layer = occlusionOrder(band, sequence)
  const id = testId ?? `web-occlusion-${sequence}`
  useLayoutEffect(() => {
    if (!active || hidden || !PATCHED_NATIVE) {
      webHost.occlusion(layer, null)
      return
    }
    const stop = observeElementBounds(renderer, { testId: id }, event => webHost.occlusion(layer, event.clippedRect, radius, dim, layer, inputOnly))
    return () => { stop(); webHost.occlusion(layer, null) }
  }, [renderer, id, layer, radius, dim, inputOnly, active, hidden])
  return { id, layer }
}

/**
 * Cut native child web views out beneath a specific mounted GPUI element (by node id).
 * Safe with split panes (no duplicate testId collisions), `<Presence>` transitions,
 * hidden background chat tabs (`useChatHidden`), and stock native builds (`!PATCHED_NATIVE`).
 * The returned ref carries `layer`: wrap children in `WebLayer.Provider` with it when
 * the layer can hold a page of its own, so the layer never cuts its own page.
 */
export function useWebOcclusionRef(radius = 0, active = true, dim = 0, inputOnly = false, band: OcclusionBand = 'dialog') {
  const renderer = useGpuixRequired()
  const hidden = useChatHidden()
  const [sequence] = useState(() => ++nextLayer)
  const layer = occlusionOrder(band, sequence)
  const [node, setNode] = useState<PublicInstance | null>(null)
  useLayoutEffect(() => {
    if (!node || !active || hidden || !PATCHED_NATIVE) {
      webHost.occlusion(layer, null)
      return
    }
    const stop = observeElementBounds(renderer, node.id, event => {
      webHost.occlusion(layer, event.clippedRect, radius, dim, layer, inputOnly)
    })
    return () => { stop(); webHost.occlusion(layer, null) }
  }, [renderer, node, active, hidden, layer, radius, dim, inputOnly])
  return Object.assign(setNode, { layer })
}
