import { afterAll, expect, mock, test } from 'bun:test'
import { setKeyPlatform } from '../platform/keys.ts'
import { createRequire } from 'node:module'
import { fileURLToPath, pathToFileURL } from 'node:url'
import path from 'node:path'
import type { ReactNode } from 'react'

// Written for macOS shortcuts (⌘, ⌃); the off-macOS cases set their platform themselves. CI runs these on Linux.
const restoreKeys = setKeyPlatform('darwin')
afterAll(() => restoreKeys())

mock.module('../native/visibility.ts', () => ({ isWindowVisible: () => true, onWindowVisibility: () => () => {} }))
// Spread the real module: its other exports (BACKDROP_BLUR, …) are read by modules this file imports.
const localBuild = await import('../native/local-build.ts')
mock.module('../native/local-build.ts', () => ({ ...localBuild, PATCHED_NATIVE: true }))
const { BAR, EDGE, FIT_PAD, GAP, fallbackTo, ImageViewer, LANDED, lightboxArea, lightboxBar, lightboxRect, morphFrom, onScreen, MORPH_OPEN, MORPH_CLOSE } = await import('./ImageMorph.tsx')
const { ThemeProvider } = await import('../ui.tsx')
const entry = createRequire(import.meta.url).resolve('@gpuix/react')
const { createRoot, flushSync } = await import(pathToFileURL(path.join(path.dirname(entry), 'reconciler/reconciler.js')).href)
const { handleGpuixEvent } = await import(pathToFileURL(path.join(path.dirname(entry), 'reconciler/event-registry.js')).href)

const image = fileURLToPath(new URL('../../packaging/icons/128x128@2x.png', import.meta.url))
const WINDOW = { width: 1200, height: 800 }

test('a cropped thumbnail maps to the scale it shows the image at, clipped to its box with its own radius', () => {
  const to = { x: 100, y: 100, width: 1000, height: 562 }
  const { outer, inner } = morphFrom({ rect: { x: 10, y: 700, width: 64, height: 64 }, radius: 11, fit: 'cover' }, to, true)
  expect(outer.scale).toBeCloseTo(64 / 562)
  expect(outer.translateX).toBe(42 - 600)
  expect(outer.translateY).toBe(732 - 381)
  expect(outer.shadowOpacity).toBe(0)
  // The 64 px square shows the middle 562 × 562 of the image.
  expect(inner).toEqual({ clipTop: 0, clipBottom: 0, clipLeft: 219, clipRight: 219, clipRadius: 11 })
  // A reply image shows all of it: no crop.
  const reply = morphFrom({ rect: { x: 0, y: 0, width: 280, height: 157.36 }, radius: 12, fit: 'contain' }, to, true)
  expect(reply.outer.scale).toBeCloseTo(0.28)
  expect(reply.inner.clipLeft).toBeCloseTo(0)
  expect(reply.inner.clipTop).toBeCloseTo(0)
  // An addon without `paintClip`: the plain zoom by width, nothing clipped.
  expect(morphFrom({ rect: { x: 10, y: 700, width: 64, height: 64 }, radius: 11, fit: 'cover' }, to, false)).toMatchObject({ outer: { scale: 0.064 }, inner: {} })
})

test('a thumbnail that left the screen gets a shrink and fade towards where it was, inside the window', () => {
  expect(onScreen({ x: 10, y: 10, width: 64, height: 64 }, WINDOW)).toBe(true)
  expect(onScreen({ x: 10, y: -50, width: 64, height: 64 }, WINDOW)).toBe(false)
  expect(onScreen(null, WINDOW)).toBe(false)
  const to = lightboxRect(WINDOW, { width: 256, height: 256 })
  const back = fallbackTo({ rect: { x: 40, y: -400, width: 64, height: 64 }, radius: 12, fit: 'cover' }, WINDOW, to, true)
  expect(back.outer.opacity).toBe(0)
  expect(back.outer.translateY).toBe(32 - (to.y + to.height / 2))
})

function harness() {
  const custom = new Map<number, Record<string, any>>(), style = new Map<number, Record<string, any>>(), moves: string[] = [], children = new Map<number, number[]>()
  let resized: ((error: Error | null, event: unknown) => void) | undefined
  const renderer = {
    applyBatch(json: string) {
      for (const [op, id, a, b] of JSON.parse(json) as [string, number, any, any][]) {
        if (op === 'createElement') custom.set(id, {})
        else if (op === 'setCustomProp') custom.get(id)![a] = b
        else if (op === 'setStyle') style.set(id, a)
        else if (op === 'appendChild') children.set(id, [...(children.get(id) ?? []), a])
      }
      return []
    },
    setWindowKeyEvents() {}, setWindowSelectionChange() {},
    addLayoutObserver: (target: unknown, callback: (error: Error | null, event: unknown) => void) => { if (target === null) resized = callback; return 1 },
    removeLayoutObserver() {}, isLayoutObserverActive: () => true,
    getWindowSize: () => WINDOW,
    getMotionCapabilities: () => ({ rotate: true, physicalSprings: true, paintClip: true }),
    focusNextWithin: (id: number) => moves.push(`next:${id}`),
    focusPreviousWithin: (id: number) => moves.push(`previous:${id}`),
  }
  const root = createRoot(renderer)
  const render = (node: ReactNode) => flushSync(() => root.render(<ThemeProvider>{node}</ThemeProvider>))
  const id = (testId: string) => [...custom].find(([, props]) => props.testId === testId)![0]
  const props = (testId: string) => custom.get(id(testId))!
  const fire = (testId: string, payload: Record<string, unknown>) => flushSync(() => handleGpuixEvent({ elementId: id(testId), ...payload }, renderer))
  return { root, render, id, props, fire, style, moves, children, resize: (event: unknown) => flushSync(() => resized!(null, event)), custom }
}

test('a pointer open morphs from the thumbnail and a pointer close returns into where it is now', () => {
  const h = harness()
  const from = { rect: { x: 40, y: 600, width: 64, height: 64 }, radius: 11, fit: 'cover' as const }
  let now: typeof from | null = from
  const closed: string[] = []
  h.render(<ImageViewer testId="viewer" src={image} label="icon.png" from={from} source={() => now} onClose={() => closed.push('closed')} />)
  const rect = lightboxRect(WINDOW, { width: 256, height: 256 }), area = lightboxArea(WINDOW)
  const start = morphFrom(from, rect, true, area)
  const outer = h.props('viewer-image').paintTransform, inner = [...h.custom.values()].find(p => p.paintTransform?.animate?.clipRadius !== undefined)!.paintTransform
  expect(outer).toMatchObject({ initial: start.outer, animate: LANDED.outer, transition: MORPH_OPEN })
  expect(inner).toMatchObject({ initial: start.inner, animate: LANDED.inner, transition: MORPH_OPEN })
  // The scrim and the toolbar share the image's timing; the timing is the iOS zoom curve at 260 ms open, 200 ms back.
  expect(h.props('viewer-bar').paintTransform.transition).toEqual(MORPH_OPEN)
  expect(h.props('viewer-scrim').paintTransform.transition).toEqual(MORPH_OPEN)
  expect(MORPH_OPEN).toEqual({ duration: 0.26, ease: [0.32, 0.72, 0, 1] })
  expect(MORPH_CLOSE).toEqual({ duration: 0.2, ease: [0.32, 0.72, 0, 1] })
  // The thumbnail moved while the preview was open; the close lands on its new rect, retargeting from the value on screen.
  now = { ...from, rect: { ...from.rect, y: 500 } }
  h.fire('viewer-scrim', { eventType: 'click' })
  const back = morphFrom(now, rect, true, area)
  const closing = h.props('viewer-image').paintTransform
  expect(closing).toMatchObject({ initial: false, animate: back.outer, transition: MORPH_CLOSE })
  expect(closed).toEqual([])
  expect(h.props('viewer-bar').paintTransform.transition).toEqual(MORPH_CLOSE)
  expect(h.props('viewer-scrim').paintTransform.transition).toEqual(MORPH_CLOSE)
  h.fire('viewer-image', { eventType: 'motionComplete', motionGeneration: closing.generation })
  expect(closed).toEqual(['closed'])
  h.root.unmount()
})

// The zoom room spans the whole area under the toolbar's top, so a toolbar laid before it sat under its backdrop and every
// button press closed the preview. The toolbar is the later sibling: it paints over the image and takes the pointer first.
test('the toolbar sits above the zoomable image, so its buttons get their clicks', () => {
  const h = harness()
  h.render(<ImageViewer testId="viewer" src={image} label="icon.png" from={null} source={() => null} onClose={() => {}} />)
  const order = h.children.get(h.id('viewer'))!
  expect(order.indexOf(h.id('viewer-bar'))).toBeGreaterThan(order.indexOf(h.id('viewer-image')))
  expect(order.indexOf(h.id('viewer-image'))).toBeGreaterThan(order.indexOf(h.id('viewer-scrim')))
  h.root.unmount()
})

// #1662 first slice: Mark up opens the tools, a drag leaves a mark, copy then
// carries it, and Escape leaves marking before it closes the preview.
test('marking up: tools open, a drag marks, copy carries the mark, Escape exits marking first', () => {
  const h = harness()
  const closed: string[] = []
  h.render(<ImageViewer testId="viewer" src={image} label="icon.png" from={null} source={() => null} onClose={() => closed.push('closed')} />)
  expect(h.props('image-copy')['aria-label']).toBe('Copy image')
  h.fire('viewer-mark-up', { eventType: 'click' })
  expect(h.props('viewer-mark-up')['aria-label']).toBe('Stop marking')
  expect(h.id('image-markup-tools')).toBeGreaterThan(0)
  h.fire('image-markup-rect', { eventType: 'click' })
  h.fire('image-markup-overlay', { eventType: 'mouseDown', button: 0, x: 500, y: 350 })
  h.fire('image-markup-overlay', { eventType: 'mouseMove', pressedButton: 0, x: 650, y: 500 })
  h.fire('image-markup-overlay', { eventType: 'mouseUp' })
  expect(h.props('image-copy')['aria-label']).toBe('Copy marked image')
  expect(h.props('image-download')['aria-label']).toBe('Download marked image')
  h.fire('viewer', { eventType: 'keyDown', key: 'escape', modifiers: {} })
  expect(h.props('viewer-mark-up')['aria-label']).toBe('Mark up')
  expect(closed).toEqual([])
  h.root.unmount()
})

// #1662 third slice: the crop frame auto frames the marks, then its corners
// drag by hand and the frame the region copies follows.
test('marking up: crop frame corners drag to adjust the region', () => {
  const h = harness()
  h.render(<ImageViewer testId="viewer" src={image} label="icon.png" from={null} source={() => null} onClose={() => {}} />)
  h.fire('viewer-mark-up', { eventType: 'click' })
  // No mark yet: the crop tool is disabled and its label says why.
  expect(h.props('image-markup-crop')['aria-label']).toBe('Crop frame, add a mark first')
  h.fire('image-markup-rect', { eventType: 'click' })
  h.fire('image-markup-overlay', { eventType: 'mouseDown', button: 0, x: 500, y: 350 })
  h.fire('image-markup-overlay', { eventType: 'mouseMove', pressedButton: 0, x: 650, y: 500 })
  h.fire('image-markup-overlay', { eventType: 'mouseUp' })
  expect(h.props('image-markup-crop')['aria-label']).toBe('Crop frame')
  h.fire('image-markup-crop', { eventType: 'click' })
  // Hovering inside the frame offers the move cursor.
  h.fire('image-markup-overlay', { eventType: 'mouseMove', x: 575, y: 425 })
  expect(h.style.get(h.id('image-markup-overlay'))).toMatchObject({ cursor: 'move' })
  const before = h.props('image-markup-crop-frame')['aria-label'] as string
  expect(before).toContain('Crop frame at x ')
  // Drag from inside the frame: the whole frame moves with the pointer.
  h.fire('image-markup-overlay', { eventType: 'mouseDown', button: 0, x: 575, y: 425 })
  h.fire('image-markup-overlay', { eventType: 'mouseMove', pressedButton: 0, x: 625, y: 475 })
  h.fire('image-markup-overlay', { eventType: 'mouseUp' })
  expect(h.props('image-markup-crop-frame')['aria-label']).not.toBe(before)
  expect(h.id('image-markup-copy-region')).toBeGreaterThan(0)
  h.root.unmount()
})

// #1662 second slice: numbered markers and text labels place on a click, and
// the select tool moves and deletes one mark at a time.
test('marking up: number and text place on click, select deletes one mark', () => {
  const h = harness()
  h.render(<ImageViewer testId="viewer" src={image} label="icon.png" from={null} source={() => null} onClose={() => {}} />)
  h.fire('viewer-mark-up', { eventType: 'click' })
  h.fire('image-markup-number', { eventType: 'click' })
  h.fire('image-markup-overlay', { eventType: 'mouseDown', button: 0, x: 500, y: 350 })
  expect(h.props('image-copy')['aria-label']).toBe('Copy marked image')
  h.fire('image-markup-text', { eventType: 'click' })
  h.fire('image-markup-overlay', { eventType: 'mouseDown', button: 0, x: 600, y: 450 })
  expect(h.id('image-markup-text-input')).toBeGreaterThan(0)
  h.fire('image-markup-text-input', { eventType: 'change', value: 'this one' })
  h.fire('image-markup-text-add', { eventType: 'click' })
  // Select the numbered marker and delete it; the label keeps copy marked.
  h.fire('image-markup-select', { eventType: 'click' })
  h.fire('image-markup-overlay', { eventType: 'mouseDown', button: 0, x: 500, y: 350 })
  h.fire('image-markup-overlay', { eventType: 'mouseUp' })
  expect(h.id('image-markup-delete')).toBeGreaterThan(0)
  h.fire('image-markup-delete', { eventType: 'click' })
  expect(h.props('image-copy')['aria-label']).toBe('Copy marked image')
  // Undo brings the marker back, redo deletes it again, then delete the label too.
  h.fire('image-markup-undo', { eventType: 'click' })
  h.fire('image-markup-redo', { eventType: 'click' })
  h.fire('image-markup-overlay', { eventType: 'mouseDown', button: 0, x: 620, y: 460 })
  h.fire('image-markup-overlay', { eventType: 'mouseUp' })
  h.fire('viewer', { eventType: 'keyDown', key: 'backspace', modifiers: {} })
  expect(h.props('image-copy')['aria-label']).toBe('Copy image')
  h.root.unmount()
})

test('a close with the thumbnail gone shrinks and fades; Escape closes at once', () => {
  const h = harness()
  const from = { rect: { x: 40, y: 600, width: 64, height: 64 }, radius: 11, fit: 'cover' as const }
  const closed: string[] = []
  h.render(<ImageViewer testId="viewer" src={image} label="icon.png" from={from} source={() => null} onClose={() => closed.push('closed')} />)
  h.fire('viewer-close', { eventType: 'click' })
  expect(h.props('viewer-image').paintTransform.animate.opacity).toBe(0)
  h.root.unmount()

  const k = harness()
  k.render(<ImageViewer testId="viewer" src={image} label="icon.png" from={from} source={() => from} onClose={() => closed.push('escape')} />)
  k.fire('viewer', { eventType: 'keyDown', key: 'escape', modifiers: {} })
  expect(closed).toEqual(['escape'])
  k.root.unmount()
})

// ADE-70: a preview opened without a thumbnail (a work-row file chip, a link) and closed with X stayed mounted at
// opacity 0: its exit started from `initial: false`, never animated and never completed, so it took every click.
test('a preview opened without a thumbnail fades out from its shown values, lets clicks through and always unmounts', async () => {
  const h = harness()
  const closed: string[] = []
  h.render(<ImageViewer testId="viewer" src={image} label="icon.png" from={null} source={() => null} onClose={() => closed.push('closed')} />)
  h.fire('viewer-close', { eventType: 'click' })
  const exit = h.props('viewer-image').paintTransform
  expect(exit).toMatchObject({ initial: LANDED.outer, animate: { opacity: 0 } })
  expect(h.props('viewer-scrim').paintTransform).toMatchObject({ initial: { opacity: 1 }, animate: { opacity: 0 } })
  expect(h.style.get(h.id('viewer'))).toMatchObject({ pointerEvents: 'none' })
  expect(closed).toEqual([])
  // Even if the native layer never reports the exit, the preview goes away.
  await new Promise(resolve => setTimeout(resolve, exit.transition.duration * 1000 + 300))
  expect(closed).toEqual(['closed'])
  h.root.unmount()
})

// Review 2026-10-21: Tab left the open preview for the window behind it; it kept the size it opened with on a resize.
test('Tab and Shift-Tab wrap inside the open preview, and it follows window resizes', () => {
  const h = harness()
  h.render(<ImageViewer testId="viewer" src={image} label="icon.png" from={null} source={() => null} onClose={() => {}} />)
  const box = h.id('viewer')
  h.fire('viewer', { eventType: 'keyDown', key: 'tab', modifiers: {} })
  h.fire('viewer', { eventType: 'keyDown', key: 'tab', modifiers: { shift: true } })
  expect(h.moves).toEqual([`next:${box}`, `previous:${box}`])
  expect(h.style.get(box)).toMatchObject({ width: 1200, height: 800 })
  h.resize({ width: 900, height: 640, scaleFactor: 2, frame: 1 })
  expect(h.style.get(box)).toMatchObject({ width: 900, height: 640 })
  // A keyboard open is instant: nothing on the image moves.
  expect(h.props('viewer-image').paintTransform ?? undefined).toBeUndefined()
  h.root.unmount()
})

// #173: a preview opened from a gallery strip steps between the group's images with ←/→ and the toolbar buttons,
// shows where it sits, and rests at the ends.
test('gallery navigation steps with arrow keys and buttons, and stops at the ends', () => {
  const h = harness()
  const steps: string[] = []
  const gallery = (index: number) => ({ index, count: 3, onPrevious: () => steps.push('previous'), onNext: () => steps.push('next') })
  h.render(<ImageViewer testId="viewer" src={image} label="two.png" gallery={gallery(1)} from={null} source={() => null} onClose={() => {}} />)
  expect(h.id('viewer-counter')).toBeGreaterThan(0)
  h.fire('viewer', { eventType: 'keyDown', key: 'right', modifiers: {} })
  h.fire('viewer', { eventType: 'keyDown', key: 'left', modifiers: {} })
  h.fire('viewer-next', { eventType: 'click' })
  h.fire('viewer-previous', { eventType: 'click' })
  expect(steps).toEqual(['next', 'previous', 'next', 'previous'])
  // At the first image the previous step rests: dimmed, and a click does nothing.
  h.render(<ImageViewer testId="viewer" src={image} label="one.png" gallery={gallery(0)} from={null} source={() => null} onClose={() => {}} />)
  expect(h.style.get(h.id('viewer-previous'))).toMatchObject({ opacity: 0.4 })
  h.fire('viewer-previous', { eventType: 'click' })
  expect(steps).toEqual(['next', 'previous', 'next', 'previous'])
  h.root.unmount()
  // Without a gallery there are no steps and the arrows bubble on.
  const plain = harness()
  plain.render(<ImageViewer testId="viewer" src={image} label="icon.png" from={null} source={() => null} onClose={() => {}} />)
  expect([...plain.custom.values()].some(p => p.testId === 'viewer-next')).toBe(false)
  plain.root.unmount()
})

// ADE-55 follow-up: the preview zooms. A tall screenshot sheet used to open as a sliver.
import { mkdtempSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'


function pngOfSize(width: number, height: number) {
  const bytes = Buffer.alloc(33)
  Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]).copy(bytes)
  bytes.writeUInt32BE(13, 8); bytes.write('IHDR', 12); bytes.writeUInt32BE(width, 16); bytes.writeUInt32BE(height, 20)
  const file = path.join(mkdtempSync(path.join(tmpdir(), 'zoom-')), `${width}x${height}.png`)
  writeFileSync(file, bytes)
  return file
}

test('every image opens whole, centred in the window under a toolbar pinned to its top', () => {
  // The zoom room is the whole window under the toolbar, edge to edge: a zoomed picture is never boxed in the middle.
  const area = lightboxArea(WINDOW)
  expect(area).toEqual({ x: 0, y: EDGE + BAR + GAP, width: 1200, height: 800 - (EDGE + BAR + GAP) })
  // A tall sheet and a wide screenshot both show all of themselves, inside the fit margin.
  const tall = lightboxRect(WINDOW, { width: 3240, height: 6432 })
  expect(tall.height).toBe(area.height - 2 * FIT_PAD)
  expect(Math.abs(tall.x + tall.width / 2 - 600)).toBeLessThanOrEqual(1)
  const wide = lightboxRect(WINDOW, { width: 6000, height: 900 })
  expect(wide.width).toBe(1200 - 2 * FIT_PAD)
  expect(Math.abs(wide.y + wide.height / 2 - (area.y + area.height / 2))).toBeLessThanOrEqual(1)
  // A small picture keeps its own size.
  const small = lightboxRect(WINDOW, { width: 256, height: 256 })
  expect(small).toMatchObject({ width: 256, height: 256 })
  // The toolbar sits at the top, centred, never narrower than its controls need nor wider than 720.
  expect(lightboxBar(WINDOW, small)).toEqual({ x: 380, y: EDGE, width: 440, height: BAR })
  expect(lightboxBar(WINDOW, wide).width).toBe(720)
})

test('a tall image opens whole with the morph; ⌘-scroll zooms, scroll then pans, a double click toggles 100%, ⌘0 fits', () => {
  const h = harness()
  const from = { rect: { x: 40, y: 600, width: 64, height: 64 }, radius: 11, fit: 'cover' as const }
  h.render(<ImageViewer testId="viewer" src={pngOfSize(1620, 3240)} label="sheet.png" from={from} source={() => from} onClose={() => {}} />)
  // It opens whole, so the thumbnail matches it: a morph, not a fade.
  expect(h.props('viewer-image').paintTransform).toMatchObject({ animate: LANDED.outer, transition: MORPH_OPEN })
  const stage = () => h.props('viewer-zoom-surface-stage').paintTransform.animate
  expect(stage()).toMatchObject({ scale: 1, translateX: 0, translateY: 0 })
  // Fitted, all of it is on screen: there is nothing to pan.
  h.fire('viewer-zoom-surface', { eventType: 'scroll', x: 600, y: 300, deltaX: 0, deltaY: -200, precise: true, modifiers: {} })
  expect(stage().translateY).toBe(0)
  h.fire('viewer-zoom-surface', { eventType: 'scroll', x: 600, y: 300, deltaX: 0, deltaY: 40, precise: true, modifiers: { cmd: true } })
  expect(stage().scale).toBeGreaterThan(1)
  // Zoomed past the room, a scroll pans down the sheet.
  const before = stage().translateY
  h.fire('viewer-zoom-surface', { eventType: 'scroll', x: 600, y: 300, deltaX: 0, deltaY: -200, precise: true, modifiers: {} })
  expect(stage().translateY).toBeLessThan(before)
  h.fire('viewer', { eventType: 'keyDown', key: '0', modifiers: { cmd: true } })
  expect(stage()).toMatchObject({ scale: 1, translateY: 0 })
  // Reduce Motion is off here: a discrete change eases; a wheel step does not.
  h.fire('viewer-zoom-surface', { eventType: 'click', x: 600, y: 300, button: 0, clickCount: 2 })
  expect(h.props('viewer-zoom-surface-stage').paintTransform.transition.duration).toBeGreaterThan(0)
  h.fire('viewer-zoom-surface', { eventType: 'scroll', x: 600, y: 300, deltaX: 0, deltaY: -10, precise: true, modifiers: {} })
  expect(h.props('viewer-zoom-surface-stage').paintTransform.transition.duration).toBe(0)
  h.root.unmount()
})

// Review 2026-10-23: Escape closed the preview and then bubbled on (GPUIX bubbles a keystroke through every ancestor and then
// the window handlers unless a handler stops it). An empty composer's window handler cancels the agent's turn on Escape while a
// request is pending, and the preview hands focus back to that composer as it closes.
test('Escape closes the preview and stops there; zoom keys stop there too; other keys bubble on', () => {
  const h = harness()
  const closed: string[] = [], outer: string[] = []
  h.render(<div testId="card" onKeyDown={(e: { key?: string }) => outer.push(e.key ?? '')}>
    <ImageViewer testId="viewer" src={pngOfSize(1620, 3240)} label="sheet.png" from={null} source={() => null} onClose={() => closed.push('closed')} />
  </div>)
  // Native sends one keystroke to the focused element, then to each ancestor, sharing its id.
  const press = (key: string, keystrokeId: number, modifiers = {}) => {
    h.fire('viewer', { eventType: 'keyDown', key, modifiers, keystrokeId })
    h.fire('card', { eventType: 'keyDown', key, modifiers, keystrokeId })
  }
  press('=', 1, { cmd: true })
  expect(h.props('viewer-zoom-surface-stage').paintTransform.animate.scale).toBeGreaterThan(1)
  press('a', 2)
  expect(outer).toEqual(['a'])
  // Zoomed in, Escape still closes (Quick Look's rule; ⌘0 is the way back to fit) and the card never hears it.
  press('escape', 3)
  expect(closed).toEqual(['closed'])
  expect(outer).toEqual(['a'])
  h.root.unmount()
})
