// A display formula (`$$...$$` or a ```math fence, #75): the header carries a Preview/Source switch
// and a copy action that reads the TeX source as written; the preview is the typeset formula as an
// image (`math.ts`), centered at its natural size. Failures stay readable as source with a note,
// exactly like a Mermaid fence. The picture is static, so reduced motion has nothing to still, and
// it is typeset at the transcript's text size so it scales with the interface.
import { memo, useEffect, useRef, useState } from 'react'
import { useGpuixRequired, type PublicInstance } from '@gpuix/react'
import { observeElementBounds } from '../native/layout.ts'
import { Label, useTheme } from '../ui.tsx'
import { CopyAction } from './bubble.tsx'
import { Segmented } from '../kit/Segmented.tsx'
import { CODE, TEXT, muted } from './kit.tsx'
import { CodeChunk, lineChunks } from './markdown.tsx'
import { formulaColor, renderMath, type FormulaImage } from './math.ts'
import { webHost } from '../native/webview.ts'
import { formulaLabel, formulaNote, type FormulaStatus } from './mathFallback.ts'

/** The formula sits in the code surface's padding; past this height it scales down to fit. */
const CANVAS = { top: 8, side: 16, bottom: 16, maxHeight: 384 }
let lastWidth = 640

export function useFormula(tex: string, color: string, embedded: boolean = webHost.available): { status: FormulaStatus; image?: FormulaImage } {
  const [result, setResult] = useState<{ tex: string; color: string; image: FormulaImage | null } | null>(null)
  useEffect(() => {
    if (!embedded) return
    const control = new AbortController()
    void renderMath(tex, color, TEXT.size, control.signal).then(image => { if (!control.signal.aborted) setResult({ tex, color, image }) })
    return () => control.abort()
  }, [tex, color, embedded])
  if (!embedded) return { status: 'unsupported' }
  const current = result?.tex === tex && result.color === color ? result : null
  return current ? (current.image ? ({ status: 'ready', image: current.image } as const) : ({ status: 'failed' } as const)) : ({ status: 'loading' } as const)
}

function Segment({ source, onChange }: { source: boolean; onChange: (source: boolean) => void }) {
  return <Segmented testId="math" aria-label="Formula view" size="sm" value={source ? 'source' : 'preview'} onChange={value => onChange(value === 'source')} options={[{ value: 'preview', label: 'Preview' }, { value: 'source', label: 'Source' }]} />
}

/** `tex` is typeset; `source` is what the reader wrote, which the source view shows and Copy reads. */
export const MathBlock = memo(function MathBlock({ tex, source, showSource, onSource }: { tex: string; source: string; showSource: boolean; onSource: (source: boolean) => void }) {
  const t = useTheme()
  const renderer = useGpuixRequired()
  const formula = useFormula(tex, formulaColor(t.text, t.variant === 'dark'))
  const [width, setWidth] = useState(lastWidth)
  const node = useRef<PublicInstance | null>(null)
  const [mounted, setMounted] = useState<PublicInstance | null>(null)
  useEffect(() => {
    if (!mounted) return
    return observeElementBounds(renderer, mounted.id, event => { if (event.rect && Math.abs(event.rect.width - lastWidth) >= 1) { lastWidth = event.rect.width; setWidth(event.rect.width) } })
  }, [renderer, mounted])
  const image = formula.status === 'ready' ? formula.image : null
  const showImage = !!image && !showSource
  const inner = Math.max(40, width - 2 * CANVAS.side)
  const scale = image ? Math.min(1, inner / image.width, CANVAS.maxHeight / image.height) : 1
  const chunks = lineChunks(source)
  const alt = `Math formula: ${tex.length > 200 ? `${tex.slice(0, 200)}…` : tex}`
  return <div ref={el => { node.current = el; setMounted(el) }} testId="math-block" data-state={formula.status} style={{ display: 'flex', flexDirection: 'column', borderRadius: CODE.radius, overflow: 'hidden', backgroundColor: t.codeSurface }}>
    <div testId="code-header" style={{ display: 'flex', alignItems: 'center', gap: 8, minHeight: 40, paddingTop: 6, paddingBottom: 6, paddingLeft: 8, paddingRight: 8 }}>
      <div style={{ display: 'flex', flexGrow: 1, minWidth: 0, alignItems: 'center' }}>
        {image ? <Segment source={showSource} onChange={onSource} /> : <Label color={muted(t)} style={{ paddingLeft: 4 }}>{formulaLabel(formula.status)}</Label>}
      </div>
      <CopyAction text={source} testId="math-copy" />
    </div>
    {showImage
      ? <div testId="math-canvas" role="region" aria-label={alt} style={{ display: 'flex', flexDirection: 'column', alignItems: 'center', paddingTop: CANVAS.top, paddingLeft: CANVAS.side, paddingRight: CANVAS.side, paddingBottom: CANVAS.bottom }}>
        <img testId="math-image" src={image!.path} alt={alt} objectFit="contain" style={{ width: image!.width * scale, height: image!.height * scale }} />
      </div>
      : chunks.slice(0, 1).map((chunk, i) => <CodeChunk key={i} text={chunk} language="tex" wrap={false} />)}
    {formulaNote(formula.status) && <div testId="math-note" role="status" style={{ display: 'flex', paddingLeft: 8, paddingRight: 8, paddingTop: 4, paddingBottom: 8 }}>
      <Label color={muted(t)} lineHeight={21} style={{ whiteSpace: 'normal' }}>{formulaNote(formula.status)}</Label>
    </div>}
  </div>
})
