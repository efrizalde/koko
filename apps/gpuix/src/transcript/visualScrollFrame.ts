// What an inline figure shows while the chat scrolls. A page that moves with its row (`stays`) simply stays live, and a
// frame is kept only for when it leaves the screen. Elsewhere (macOS, or an older renderer) a live page is a native view
// that follows once JS has heard the row's new bounds, so a busy moment leaves it over other text: there the row shows a
// frame of the page and the page is transparent. The frame is the page as it looks now, never the daemon's picture (the
// page before anyone used it): until one is captured and decoded, the page itself stays. The page is not hidden, so it
// keeps running, keeps the keyboard, and is back without a repaint.
import { useCallback, useEffect, useLayoutEffect, useRef, useState, useSyncExternalStore } from 'react'
import { webHost } from '../native/webview.ts'
import { captureFrame, docFrame, subscribeDocs } from './visualDocs.ts'

/** One picture replaces the other only after it is on screen (GPUI and the native host present separately): two frames at 60 Hz. */
const OVERLAP_MS = 34
/** After a press or a new look, how long the page gets to settle before it is captured. */
const SETTLE_MS = 500

export function useScrollFrame({ id, ready, scrolling, look, height, enabled, stays = false }: {
  id: string
  /** The page is on screen in this figure and has faded in. */
  ready: boolean
  scrolling: boolean
  /** The width, theme and answer the page is drawn with: a frame of another look is not shown. */
  look: string
  height: number
  /** False where no frame is taken: the page is too tall for one, or the platform draws it with the row. */
  enabled: boolean
  /** The page moves with its row by itself, so nothing stands in for it. */
  stays?: boolean
}) {
  const held = useSyncExternalStore(subscribeDocs, () => docFrame(id))
  const frame = held?.look === look ? held : null
  const [decoded, setDecoded] = useState('')
  /** Captured during this scroll: an older frame may be behind the page. */
  const [fresh, setFresh] = useState(false)
  const [lingering, setLingering] = useState(false)
  const latest = useRef({ look, height, capture: false })
  latest.current = { look, height, capture: enabled && ready }

  useEffect(() => {
    if (!enabled || !ready || !scrolling) return
    let current = true
    void captureFrame(id, look, latest.current.height).then(ok => { if (current) setFresh(ok) })
    return () => { current = false; setFresh(false) }
  }, [id, enabled, ready, scrolling, look])

  const covering = enabled && !stays && ready && scrolling && fresh && !!frame && decoded === frame.path
  useLayoutEffect(() => {
    if (!covering) return
    setLingering(true)
    const fade = setTimeout(() => webHost.present(id, { opacity: 0 }), OVERLAP_MS)
    return () => {
      clearTimeout(fade)
      webHost.present(id, { opacity: 1 })
    }
  }, [covering, id])
  useEffect(() => {
    if (covering || !lingering) return
    const drop = setTimeout(() => setLingering(false), OVERLAP_MS)
    return () => clearTimeout(drop)
  }, [covering, lingering])

  const settle = useRef<ReturnType<typeof setTimeout> | undefined>(undefined)
  useEffect(() => () => clearTimeout(settle.current), [id])
  const captureSoon = useCallback(() => {
    clearTimeout(settle.current)
    settle.current = setTimeout(() => { if (latest.current.capture) void captureFrame(id, latest.current.look, latest.current.height) }, SETTLE_MS)
  }, [id])
  /** The reader pressed inside the page: show it again, and keep a frame of the result for when it leaves the screen. */
  const pressed = useCallback(() => { setFresh(false); captureSoon() }, [captureSoon])
  // A page that has just come up, or has another width or theme, has no frame, and the daemon's picture shows it as it
  // was before anyone used it. A press that opened the page is not reported as one, so this does not wait for a press.
  useEffect(() => { if (enabled && ready) captureSoon() }, [enabled, look, ready, captureSoon])
  return { frame, showing: covering || lingering, pressed, decoded: setDecoded }
}
