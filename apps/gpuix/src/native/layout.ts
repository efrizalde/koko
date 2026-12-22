import { errorMessage } from '../../../../packages/koko-client/src/problem.ts'

export type LayoutRect = { x: number; y: number; width: number; height: number }
export type WindowResizeEvent = { width: number; height: number; scaleFactor: number; frame: number }
/** Window coordinates: x, y, width, height, then top-left/right, bottom-right/left radii. */
export type RoundedLayoutClip = [number,number,number,number,number,number,number,number]
export type ElementBoundsEvent = { elementId: number | null; rect: LayoutRect | null; clippedRect: LayoutRect | null; roundedClips?: RoundedLayoutClip[] | null; scrollTop?: [number, number] | null; frame: number }
export type BoundsTarget = number | { testId: string } | { id: number }
interface LayoutRenderer {
  addLayoutObserver(target: number | { testId: string } | null, callback: (error: Error | null, value: unknown) => void): number
  removeLayoutObserver(token: number): void
  addLayoutFollower?(target: number, key: number, library: string, callback: (error: Error | null, value: unknown) => void): number
}
/** The web page over an element (`webHost.place`'s `follow`): `library` moves it in the frame that paints the element. */
export type Follow = { key: number; library: string }
/** Whether this build of the renderer can move a page with its element. */
export const canFollow = (renderer: object) => typeof (renderer as LayoutRenderer).addLayoutFollower === 'function'
function observe<T>(renderer: object, target: number | { testId: string } | null, callback: (event: T) => void, follow?: Follow): () => void {
  const native = renderer as LayoutRenderer
  if (typeof native.addLayoutObserver !== 'function') throw Error('Layout observers require the current Koko native build')
  let live = true
  // `live` drops callbacks queued before a JS removal. No native liveness check per callback: off macOS it is a
  // waited UI-thread round trip on every layout event (scrolling). A callback queued as the window closes still
  // runs; the window and app are going away with it.
  const unmounted = (error: unknown) => error instanceof Error && errorMessage(error) === 'Element is not mounted'
  const removed = () => {
    console.warn('[layout-observer] Element is not mounted', target)
    callback({ elementId: typeof target === 'number' ? target : null, rect: null, clippedRect: null, frame: 0 } as T)
  }
  let token: number
  const heard = (error: Error | null, event: unknown) => {
    if (!live) return
    if (error) { if (unmounted(error)) removed(); else console.error(error); return }
    callback(event as T)
  }
  try { token = follow ? native.addLayoutFollower!(target as number, follow.key, follow.library, heard) : native.addLayoutObserver(target, heard) } catch (error) {
    if (!unmounted(error) || target === null) throw error
    removed()
    live = false
    return () => {}
  }
  return () => {
    if (!live) return
    live = false
    // Window teardown has already discarded the native subscription.
    try { native.removeLayoutObserver(token) } catch { /* Closed window. */ }
  }
}
/** Initial size after paint, then changed sizes only. No JS timer. */
export function onWindowResize(renderer: object, callback: (event: WindowResizeEvent) => void) {
  return observe(renderer, null, callback)
}
/** Numeric refs stay attached to that host; test IDs follow replacements. */
export function observeElementBounds(renderer: object, target: BoundsTarget, callback: (event: ElementBoundsEvent) => void) {
  return observe(renderer, typeof target === 'object' && 'id' in target ? target.id : target, callback)
}
/** `observeElementBounds` for the element a web page sits on: the page moves natively with it, and `callback` hears only
 *  that its size, or whether any of it is visible, changed. */
export function followElement(renderer: object, id: number, follow: Follow, callback: (event: ElementBoundsEvent) => void) {
  return observe(renderer, id, callback, follow)
}
