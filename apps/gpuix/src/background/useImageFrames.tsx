// Frame-by-frame pixel uploads that never free the frame on screen.
//
// GPUIX's `setImagePixels` drops the element's previous image from the atlas at once, while the presented scene
// can still point at it. On Windows that panics in `directx_atlas.rs`. So frames rotate through three `<img>`
// elements: the one being overwritten has been hidden for two frames. (GPUIX has no `display: none`.)
import type { ImgInstance, StyleDesc } from '@gpuix/react'
import { useRef, useState } from 'react'

const SLOTS = [0, 1, 2] as const

export function useImageFrames(style: StyleDesc) {
  const nodes = useRef<(ImgInstance | null)[]>([])
  const next = useRef(0)
  const [shown, setShown] = useState(0)
  const push = (width: number, height: number, pixels: Buffer) => {
    const slot = next.current
    const node = nodes.current[slot]
    if (!node?.setImagePixels) return
    node.setImagePixels(width, height, pixels, { format: 'bgra' })
    next.current = (slot + 1) % SLOTS.length
    setShown(slot)
  }
  const layers = SLOTS.map((slot) => (
    <img key={slot} ref={(node: ImgInstance | null) => { nodes.current[slot] = node }} alt="" objectFit="fill" style={{ ...style, visibility: slot === shown ? 'visible' : 'hidden' }} />
  ))
  return { push, layers }
}
