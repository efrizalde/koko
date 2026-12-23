// A settled ```mermaid fence (`components/koko/MermaidBlock.tsx`): the code header carries a
// Preview/Source switch with a sliding pill and a grouped expand / copy-image / copy-source
// toolbar; the preview is the rendered diagram as an image (`mermaid.ts`), failures stay readable
// as source with a note. Expanding opens the diagram tab below: the same picture on the shared
// zoom surface (`motion/ZoomSurface.tsx`), so a large diagram pans (drag, two-finger scroll,
// arrows), zooms about the pointer (pinch, modifier-scroll, double click, buttons, keys), fits
// again on reset, and can go full screen, with its source and copies in the same grouped toolbar.
import { readFileSync } from 'node:fs'
import { memo, useEffect, useState } from 'react'
import { useGpuixRequired } from '@gpuix/react'
import { N } from '../nav/glyphs.ts'
import { glyph } from '../icons.tsx'
import { onFrame } from '../native/frame.ts'
import { ZoomPane, ZoomSurface, useZoomController, useZoomOrigin } from '../motion/ZoomSurface.tsx'
import { PopupLayer } from '../composer/Menu.tsx'
import { Tip } from '../nav/overlay.tsx'
import { useNativeWindowSize } from '../native/layout-hooks.ts'
import { copyImage } from '../platform/files.ts'
import { noteFullscreenLayer } from '../shell/fullscreenLayer.ts'
import { toast } from '../shell/toasts.tsx'
import { Label, REDUCED_MOTION, ink, useTheme } from '../ui.tsx'
import { CopyAction } from './bubble.tsx'
import { copyText } from './store.ts'
import { rasterizeSvg } from './shareImage.ts'
import { IconButton } from '../kit/IconButton.tsx'
import { Segmented } from '../kit/Segmented.tsx'
import { CODE, muted } from './kit.tsx'
import { CodeChunk, lineChunks } from './markdown.tsx'
import { T } from './glyphs.ts'
import { usePaneAccess } from '../state.ts'
import { openTabFromPane } from '../tabs/open.ts'
import { mermaidAvailable, renderMermaid, type DiagramImage } from './mermaid.ts'
import { diagramBody, diagramDisplaySize, diagramLabel, diagramNote, diagramPlaceholderHeight, knownDiagramSize, rememberDiagramSize, type DiagramStatus } from './mermaidFallback.ts'
import { A } from '../motion/actionGlyphs.ts'

const CANVAS = { top: 8, side: 16, bottom: 16, estimateMaxHeight: 384 }
const FULL_SCREEN = glyph('full-screen'), EXIT_FULL = glyph('arrow-shrink-02')
const PLUS = glyph('plus-sign'), MINUS = glyph('minus-sign')
const SOURCE = glyph('source-code'), IMAGE = glyph('image-01')

/** Copy the diagram as a PNG in the theme it was rendered in: its SVG already carries that theme's
 * colours, and the raster's background is the same canvas colour the worker painted behind it. */
function useCopyDiagramImage(image: DiagramImage | null | undefined, dark: boolean) {
  const renderer = useGpuixRequired()
  return () => {
    if (!image) return
    void (async () => {
      const svg = readFileSync(image.path, 'utf8')
      const png = await rasterizeSvg(svg, image.width, image.height, dark ? '#18181b' : '#ffffff')
      copyImage(renderer, png)
      toast.success('Image copied')
    })().catch(() => toast.error('Unable to copy image', { description: 'Copy the source instead, or reopen the diagram and retry.' }))
  }
}

export function useDiagram(code: string, dark: boolean, embedded: boolean = mermaidAvailable()): { status: DiagramStatus; image?: DiagramImage } {
  const [result, setResult] = useState<{ code: string; dark: boolean; image: DiagramImage | null } | null>(null)
  useEffect(() => {
    if (!embedded) return
    const control = new AbortController()
    void renderMermaid(code, dark, control.signal).then(image => {
      // Remember the size even when this mount is gone: the next placeholder reserves it exactly.
      if (image) rememberDiagramSize(code, image)
      if (!control.signal.aborted) setResult({ code, dark, image })
    })
    return () => control.abort()
  }, [code, dark, embedded])
  if (!embedded) return { status: 'unsupported' }
  const current = result?.code === code && result.dark === dark ? result : null
  return current ? (current.image ? ({ status: 'ready', image: current.image } as const) : ({ status: 'failed' } as const)) : ({ status: 'loading' } as const)
}

function Segment({ source, onChange }: { source: boolean; onChange: (source: boolean) => void }) {
  return <Segmented testId="diagram" aria-label="Diagram view" size="sm" value={source ? 'source' : 'preview'} onChange={value => onChange(value === 'source')} options={[{ value: 'preview', label: 'Preview' }, { value: 'source', label: 'Source' }]} />
}

export const MermaidBlock = memo(function MermaidBlock({ code, source, onSource }: { code: string; source: boolean; onSource: (source: boolean) => void }) {
  const t = useTheme()
  const dark = t.variant === 'dark'
  const diagram = useDiagram(code, dark)
  const pane = usePaneAccess()
  const [width, setWidth] = useState(640)
  const image = diagram.status === 'ready' ? diagram.image : null
  const copyDiagramImage = useCopyDiagramImage(image, dark)
  const body = diagramBody(diagram.status, source)
  // The reserved box is immediate; its label waits a beat so a fast render never flashes it.
  const [labelled, setLabelled] = useState(false)
  useEffect(() => {
    if (body !== 'placeholder') { setLabelled(false); return }
    const timer = setTimeout(() => setLabelled(true), 180)
    return () => clearTimeout(timer)
  }, [body])
  const inner = Math.max(40, width - 2 * CANVAS.side)
  // Inline fit is the natural size, capped at the column: a narrow diagram is
  // centered at its own scale instead of stretched to fill, labels staying
  // near body size. Zoom still scales from this fit.
  const display = image ? diagramDisplaySize(inner, image) : { width: inner, height: 0 }
  const showImage = body === 'image'
  const viewport = display
  const { node, origin } = useZoomOrigin(showImage)
  const controller = useZoomController({ image: image ? viewport : null, viewport, origin, scaleFactor: 1, fitRange: { min: 1, max: 3 }, reduced: REDUCED_MOTION, scheduleFrame: onFrame })
  useEffect(() => controller.reset(), [controller, code])
  const outline = ink(t, 0.1)
  const chunks = lineChunks(code)
  return <div onLayout={e => { if (e.width && e.width > 0) setWidth(e.width) }} testId="mermaid-block" data-state={diagram.status} style={{ display: 'flex', flexDirection: 'column', borderRadius: CODE.radius, overflow: 'hidden', backgroundColor: t.codeSurface }}>
    <div testId="code-header" style={{ display: 'flex', alignItems: 'center', gap: 8, minHeight: 40, paddingTop: 6, paddingBottom: 6, paddingLeft: 8, paddingRight: 8 }}>
      <div style={{ display: 'flex', flexGrow: 1, minWidth: 0, alignItems: 'center' }}>
        {image ? <Segment source={source} onChange={onSource} /> : <Label color={muted(t)} style={{ paddingLeft: 4 }}>{diagramLabel(diagram.status)}</Label>}
      </div>
      {showImage && width >= 344 && <>
        <Tip label="Zoom out" side="top" size={24}><IconButton testId="diagram-zoom-out" label="Zoom out" icon={MINUS} motion="zoomOut" size="sm" onClick={() => controller.step(-1)} /></Tip>
        <Tip label="Reset zoom" side="top" size={24}><IconButton testId="diagram-fit" label="Reset zoom" icon={N.refresh} motion="zoomReset" size="sm" onClick={() => controller.fit()} /></Tip>
        <Tip label="Zoom in" side="top" size={24}><IconButton testId="diagram-zoom-in" label="Zoom in" icon={PLUS} motion="zoomIn" size="sm" onClick={() => controller.step(1)} /></Tip>
      </>}
      {image && <Tip label="Open diagram in a tab" side="top" size={24}><IconButton testId="diagram-expand" label="Open diagram in a tab" icon={A.openDiagram} motion="openDiagram" size="sm" onClick={() => openTabFromPane(pane.id, { kind: 'mermaid', code, title: 'Diagram' })} /></Tip>}
      {image && <Tip label="Copy image" side="top" size={24}><IconButton testId="diagram-copy-image" label="Copy image" icon={IMAGE} motion="copyImage" size="sm" onClick={copyDiagramImage} /></Tip>}
      <CopyAction code text={code} testId="code-copy" />
    </div>
    {body === 'image'
      ? <div testId="diagram-canvas" role="img" aria-label="Mermaid diagram" style={{ display: 'flex', flexDirection: 'column', alignItems: 'center', paddingTop: CANVAS.top, paddingLeft: CANVAS.side, paddingRight: CANVAS.side, paddingBottom: CANVAS.bottom }}>
        <div ref={node} style={{ position: 'relative', width: display.width, height: display.height, flexShrink: 0, overflow: 'hidden', borderRadius: 6 }}>
          <ZoomSurface inline testId="diagram-image" controller={controller} src={image!.path} label="Mermaid diagram" radius={6} outline={outline} />
        </div>
      </div>
      : body === 'placeholder'
        ? <div testId="diagram-placeholder" role="status" aria-label="Rendering diagram" style={{ display: 'flex', flexDirection: 'column', alignItems: 'center', justifyContent: 'center', paddingTop: CANVAS.top, paddingLeft: CANVAS.side, paddingRight: CANVAS.side, paddingBottom: CANVAS.bottom }}>
          <div style={{ display: 'flex', alignItems: 'center', justifyContent: 'center', width: knownDiagramSize(code) ? diagramDisplaySize(inner, knownDiagramSize(code)!).width : inner, height: diagramPlaceholderHeight(inner, CANVAS.estimateMaxHeight, knownDiagramSize(code)), borderRadius: 6, borderWidth: 1, borderColor: outline }}>
            {labelled && <Label color={muted(t)}>{diagramLabel('loading')}</Label>}
          </div>
        </div>
        : chunks.slice(0, 1).map((chunk, i) => <CodeChunk key={i} text={chunk} language="mermaid" wrap={false} />)}
    {diagramNote(diagram.status) && <div testId="diagram-note" role="status" style={{ display: 'flex', paddingLeft: 8, paddingRight: 8, paddingTop: 4, paddingBottom: 8 }}>
      <Label color={muted(t)} lineHeight={21} style={{ whiteSpace: 'normal' }}>{diagramNote(diagram.status)}</Label>
    </div>}
  </div>
})

/** A diagram opened as a tab (#391): the rendered picture on the shared zoom surface, or its source
 * while it renders or fails. One grouped toolbar floats over it: the zoom percentage (50–300% of
 * fit, 100% at fit, click to reset to fit), zoom out/in buttons, then source, copy source, copy
 * image and full screen, icon-only with short tooltip labels. Drag pans with a grab cursor while
 * the picture overflows, clamped to that overflow; pinch and modifier-scroll zoom about the
 * pointer, double click toggles fit/200%, and while the tab holds the keyboard +/-/0 and the
 * arrows work plain as well as with the primary modifier (`ZoomController.key`); motion follows
 * Reduce Motion through the controller. Full screen is the same pane edge to edge on an opaque surface
 * (Escape leaves) with its own zoom, so closing it returns to the tab view unchanged. */
export function MermaidTab({ code, keys }: { code: string; keys?: { current: ((event: { key?: string; modifiers?: { cmd?: boolean; ctrl?: boolean; alt?: boolean; shift?: boolean } }) => boolean) | null } | null }) {
  const t = useTheme()
  const dark = t.variant === 'dark'
  const diagram = useDiagram(code, dark)
  const image = diagram.status === 'ready' ? diagram.image : null
  const copyDiagramImage = useCopyDiagramImage(image, dark)
  const [source, setSource] = useState(false)
  const [full, setFull] = useState(false)
  const windowSize = useNativeWindowSize()
  // The tab and full screen keep separate controllers (separate zoom and pan): closing full
  // screen returns to the tab view exactly as it was left.
  const config = { image: image ? { width: image.width, height: image.height } : null, viewport: { width: 1, height: 1 }, origin: { x: 0, y: 0 }, scaleFactor: windowSize.scaleFactor, reduced: REDUCED_MOTION, fitRange: { min: 0.5, max: 3 } }
  const tabController = useZoomController(config)
  const fullController = useZoomController(config)
  const controller = full ? fullController : tabController
  useEffect(() => {
    if (!full) return
    noteFullscreenLayer(true)
    return () => noteFullscreenLayer(false)
  }, [full])
  const toolbar = () => <>
    <Tip label="Zoom out" side="bottom" size={24}><IconButton testId="mermaid-zoom-out" label="Zoom out" icon={N.zoomOut} motion="zoomOut" size="sm" onClick={() => controller.step(-1)} /></Tip>
    <Tip label="Zoom in" side="bottom" size={24}><IconButton testId="mermaid-zoom-in" label="Zoom in" icon={A.zoomIn} motion="zoomIn" size="sm" onClick={() => controller.step(1)} /></Tip>
    <div style={{ width: 1, height: 16, backgroundColor: t.borderLight, marginLeft: 2, marginRight: 2 }} />
    <Tip label={source ? 'Preview' : 'Source'} side="bottom" size={24}><IconButton testId="mermaid-tab-source" label={source ? 'Show preview' : 'Show source'} icon={source ? N.eye : A.diagramSource} motion="diagramSource" size="sm" active={source} onClick={() => setSource(v => !v)} /></Tip>
    <Tip label="Copy source" side="bottom" size={24}><IconButton testId="mermaid-tab-copy" label="Copy source" icon={T.copy} motion="copySource" size="sm" onClick={() => { copyText(code); toast.success('Source copied') }} /></Tip>
    <Tip label="Copy image" side="bottom" size={24}><IconButton testId="mermaid-tab-copy-image" label="Copy image" icon={IMAGE} motion="copyImage" size="sm" onClick={copyDiagramImage} /></Tip>
    <Tip label={full ? 'Exit full screen' : 'Full screen'} side="bottom" size={24}><IconButton testId="mermaid-tab-fullscreen" label={full ? 'Exit full screen' : 'Full screen'} icon={full ? EXIT_FULL : FULL_SCREEN} motion={full ? 'exitFullscreen' : 'fullscreen'} size="sm" onClick={() => setFull(v => !v)} /></Tip>
  </>
  const pane = image
    ? <div style={{ display: 'flex', flexDirection: 'column', flexGrow: 1, minHeight: 0, minWidth: 0, position: 'relative' }}>
        <ZoomPane src={image.path} label="Mermaid diagram" size={{ width: image.width, height: image.height }} testId="mermaid-tab" controller={controller} keys={full ? null : keys} toolbar={toolbar} vector />
        {source && <div testId="mermaid-tab-source-view" style={{ position: 'absolute', left: 0, top: 0, right: 0, bottom: 0, display: 'flex', flexDirection: 'column', padding: 24, paddingTop: 56, overflow: 'hidden', backgroundColor: t.surface }}>
          {lineChunks(code).slice(0, 1).map((chunk, i) => <CodeChunk key={i} text={chunk} language="mermaid" wrap={false} />)}
        </div>}
      </div>
    : <div style={{ display: 'flex', flexDirection: 'column', alignSelf: 'stretch', flexGrow: 1, minHeight: 0, padding: 24, gap: 8 }}>
        <Label color={muted(t)} style={{ whiteSpace: 'normal' }}>{diagram.status === 'loading' ? diagramLabel('loading') : diagramNote(diagram.status)}</Label>
        {lineChunks(code).slice(0, 1).map((chunk, i) => <CodeChunk key={i} text={chunk} language="mermaid" wrap={false} />)}
        <div style={{ position: 'absolute', top: 12, right: 12 }}><CopyAction code text={code} testId="mermaid-tab-copy" /></div>
      </div>
  if (full && image) return <PopupLayer still material="none" position={{ x: 0, y: 0 }} priority={4} testId="mermaid-fullscreen" tabIndex={0}
    onKeyDown={(e: { key?: string; modifiers?: { cmd?: boolean; ctrl?: boolean; alt?: boolean; shift?: boolean }; preventDefault?: () => void }) => { if (e.key === 'escape') setFull(false); else if (controller.key(e)) e.preventDefault?.() }}
    style={{ display: 'flex', flexDirection: 'column', width: windowSize.width, height: windowSize.height, backgroundColor: t.surface }}>
    {pane}
  </PopupLayer>
  return <div testId="mermaid-tab" style={{ display: 'flex', flexDirection: 'column', flexGrow: 1, minHeight: 0, minWidth: 0, position: 'relative' }}>{pane}</div>
}
