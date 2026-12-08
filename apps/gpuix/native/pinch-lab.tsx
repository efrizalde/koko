import '../src/native/local-build.ts'
import { render, useGpuixRequired } from '@gpuix/react'
import { fileURLToPath } from 'node:url'
import { THEMES } from '../src/theme.ts'
import { ThemeProvider } from '../src/ui.tsx'
import { ZoomPane } from '../src/motion/ZoomSurface.tsx'

// The image tab's zoom pane (the lightbox uses the same ZoomSurface). The buttons send a native trackpad pinch
// (`simulatePinch`: GPUI's PinchEvent, as macOS magnify and Linux pinch gestures deliver it) at the pane's centre.
const t = THEMES.dark
const image = fileURLToPath(new URL('../../../assets/release-background.png', import.meta.url))

function Lab() {
  const renderer = useGpuixRequired() as unknown as { simulatePinch?: (x: number, y: number, delta: number, phase: string) => void; getElementBounds?: (id: number) => { x: number; y: number; width: number; height: number } | null }
  const pinch = (delta: number) => {
    const pane = slot.pane
    const b = pane ? renderer.getElementBounds?.(pane.id) : null
    if (!b) return
    const x = b.x + b.width / 2, y = b.y + b.height / 2
    renderer.simulatePinch?.(x, y, 0, 'started')
    for (let i = 0; i < 4; i++) renderer.simulatePinch?.(x, y, delta, 'moved')
    renderer.simulatePinch?.(x, y, 0, 'ended')
  }
  return <ThemeProvider>
    <div testId="ready" style={{ width: '100%', height: '100%', backgroundColor: t.surface, display: 'flex', flexDirection: 'column' }}>
      <div style={{ display: 'flex', gap: 8, padding: 8 }}>
        <div testId="pinch-in" onClick={() => pinch(0.1)} style={{ padding: 6, backgroundColor: t.hover }}><text style={{ color: t.text }}>Pinch in</text></div>
        <div testId="pinch-out" onClick={() => pinch(-0.1)} style={{ padding: 6, backgroundColor: t.hover }}><text style={{ color: t.text }}>Pinch out</text></div>
        <text testId="has-pinch" style={{ color: t.text }}>{typeof renderer.simulatePinch === 'function' ? 'native pinch' : 'no native pinch'}</text>
      </div>
      <div ref={(node: { id: number } | null) => { slot.pane = node }} style={{ display: 'flex', flexGrow: 1, minHeight: 0 }}>
        <ZoomPane src={image} label="release-background.png" />
      </div>
    </div>
  </ThemeProvider>
}
const slot: { pane: { id: number } | null } = { pane: null }
render(<Lab />, { title: 'Pinch to zoom', width: 640, height: 480, focus: false })
