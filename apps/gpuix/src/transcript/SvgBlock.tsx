// A settled ```svg fence: the code header carries a Preview/Source switch and an expand button;
// the preview is the sanitized picture (`svgImage.ts`) drawn by the native SVG renderer, and a
// fence that cannot be drawn stays readable as source with a note. Fixed-color artwork keeps its
// colors on a light canvas in dark mode; theme-following artwork recolors with the theme.
import { memo, useEffect, useMemo, useRef, useState } from 'react'
import { useGpuixRequired, type PublicInstance } from '@gpuix/react'
import { observeElementBounds } from '../native/layout.ts'
import { Label, ink, useTheme } from '../ui.tsx'
import { CopyAction } from './bubble.tsx'
import { IconButton } from '../kit/IconButton.tsx'
import { Segmented } from '../kit/Segmented.tsx'
import { CODE, muted } from './kit.tsx'
import { CodeChunk, lineChunks } from './markdown.tsx'
import { T } from './glyphs.ts'
import { usePaneAccess } from '../state.ts'
import { openTabFromPane } from '../tabs/open.ts'
import { svgImage } from './svgImage.ts'
import { svgLabel, svgNote, svgStatus } from './svgFallback.ts'
import { A } from '../motion/actionGlyphs.ts'

/** The diagram canvas rhythm: padding .5rem 1rem 1rem; the picture is at most 24rem tall. */
const CANVAS = { top: 8, side: 16, bottom: 16, maxHeight: 384 }

function Segment({ source, onChange }: { source: boolean; onChange: (source: boolean) => void }) {
  return <Segmented testId="svg" aria-label="SVG view" size="sm" value={source ? 'source' : 'preview'} onChange={value => onChange(value === 'source')} options={[{ value: 'preview', label: 'Preview' }, { value: 'source', label: 'Source' }]} />
}

export const SvgBlock = memo(function SvgBlock({ code, source, onSource }: { code: string; source: boolean; onSource: (source: boolean) => void }) {
  const t = useTheme()
  const renderer = useGpuixRequired()
  const dark = t.variant === 'dark'
  const { result, image } = useMemo(() => svgImage(code, dark, t.text), [code, dark, t.text])
  const status = svgStatus(result)
  const pane = usePaneAccess()
  const [width, setWidth] = useState(640)
  const widthRef = useRef(640)
  const [mounted, setMounted] = useState<PublicInstance | null>(null)
  useEffect(() => {
    if (!mounted) return
    return observeElementBounds(renderer, mounted.id, event => {
      if (event.rect && Math.abs(event.rect.width - widthRef.current) >= 1) {
        widthRef.current = event.rect.width
        setWidth(event.rect.width)
      }
    })
  }, [renderer, mounted])
  const showImage = !!image && !source
  const inner = Math.max(40, width - 2 * CANVAS.side)
  // Artwork shows at its own size until it outgrows the column; only then does it scale down.
  const displayWidth = image ? Math.min(inner, image.width, CANVAS.maxHeight * image.width / image.height) : 0
  const displayHeight = image ? displayWidth * image.height / image.width : 0
  const outline = ink(t, 0.1)
  const lightCanvas = dark && image && !image.themeFollowing
  const chunks = lineChunks(code)
  const note = svgNote(result)
  return <div ref={setMounted} testId="svg-block" data-state={status} style={{ display: 'flex', flexDirection: 'column', borderRadius: CODE.radius, overflow: 'hidden', backgroundColor: t.codeSurface }}>
    <div testId="code-header" style={{ display: 'flex', alignItems: 'center', gap: 8, minHeight: 40, paddingTop: 6, paddingBottom: 6, paddingLeft: 8, paddingRight: 8 }}>
      <div style={{ display: 'flex', flexGrow: 1, minWidth: 0, alignItems: 'center' }}>
        {image ? <Segment source={source} onChange={onSource} /> : <Label color={muted(t)} style={{ paddingLeft: 4 }}>{svgLabel(status)}</Label>}
      </div>
      {image && <IconButton testId="svg-expand" label="Open picture in a tab" icon={A.openPicture} motion="openPicture" size="sm" onClick={() => openTabFromPane(pane.id, { kind: 'svg', code, title: 'Picture' })} />}
      <CopyAction code text={code} testId="code-copy" />
    </div>
    {showImage
      ? <div testId="svg-canvas" role="img" aria-label="SVG picture" style={{ display: 'flex', flexDirection: 'column', alignItems: 'center', paddingTop: CANVAS.top, paddingLeft: CANVAS.side, paddingRight: CANVAS.side, paddingBottom: CANVAS.bottom }}>
        <img testId="svg-image" src={image!.path} alt="SVG picture" objectFit="contain" style={{ width: displayWidth, height: displayHeight, borderRadius: 6, borderWidth: 1, borderColor: outline, ...(lightCanvas ? { backgroundColor: '#ffffff' } : {}) }} />
      </div>
      : chunks.slice(0, 1).map((chunk, i) => <CodeChunk key={i} text={chunk} language="svg" wrap={false} />)}
    {note && <div testId="svg-note" role="status" style={{ display: 'flex', paddingLeft: 8, paddingRight: 8, paddingTop: 4, paddingBottom: 8 }}>
      <Label color={muted(t)} lineHeight={21} style={{ whiteSpace: 'normal' }}>{note}</Label>
    </div>}
  </div>
})

/** A picture opened as a tab: the sanitized artwork contained in the tab, or its source when it cannot be drawn. */
export function SvgTab({ code }: { code: string }) {
  const t = useTheme()
  const renderer = useGpuixRequired()
  const dark = t.variant === 'dark'
  const { result, image } = useMemo(() => svgImage(code, dark, t.text), [code, dark, t.text])
  const [host, setHost] = useState<PublicInstance | null>(null)
  const [box, setBox] = useState({ width: 0, height: 0 })
  useEffect(() => host ? observeElementBounds(renderer, host.id, e => { if (e.rect) setBox(b => b.width === e.rect!.width && b.height === e.rect!.height ? b : { width: e.rect!.width, height: e.rect!.height }) }) : undefined, [renderer, host])
  const room = { width: Math.max(40, box.width - 48), height: Math.max(40, box.height - 48) }
  const scale = image ? Math.min(room.width / image.width, room.height / image.height, 2) : 1
  const lightCanvas = dark && image && !image.themeFollowing
  return <div ref={setHost} testId="svg-tab" style={{ display: 'flex', flexDirection: 'column', flexGrow: 1, minHeight: 0, alignItems: 'center', justifyContent: 'center', position: 'relative' }}>
    {image ? <img testId="svg-tab-image" src={image.path} alt="SVG picture" objectFit="contain" style={{ width: image.width * scale, height: image.height * scale, borderRadius: 8, borderWidth: 1, borderColor: ink(t, 0.1), ...(lightCanvas ? { backgroundColor: '#ffffff' } : {}) }} />
      : <div style={{ display: 'flex', flexDirection: 'column', alignSelf: 'stretch', flexGrow: 1, minHeight: 0, padding: 24, gap: 8 }}>
        <Label color={muted(t)} style={{ whiteSpace: 'normal' }}>{svgNote(result)}</Label>
        {lineChunks(code).slice(0, 1).map((chunk, i) => <CodeChunk key={i} text={chunk} language="svg" wrap={false} />)}
      </div>}
    <div style={{ position: 'absolute', top: 12, right: 12 }}><CopyAction code text={code} testId="svg-tab-copy" /></div>
  </div>
}
