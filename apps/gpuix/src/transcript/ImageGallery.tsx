// A run of consecutive reply images as one gallery strip (#173): fixed-size tiles in a wrapping row, each keeping
// its own loading/failure state (`ThreadImage.tsx`), opening the shared viewer (`motion/ImageMorph.tsx`) with
// prev/next navigation across the group. A lone image never reaches here — it keeps its 280 px presentation.
import { Working } from '../kit/Working.tsx'
import { useCallback, useEffect, useMemo, useRef, useState } from 'react'
import { useGpuixRequired, type PublicInstance } from '@gpuix/react'
import { audioReference, imageSource, videoReference } from '../../../../packages/koko-client/src/responseImages.ts'
import { Label, REDUCED_MOTION, useTheme } from '../ui.tsx'
import { Icon } from '../icons.tsx'
import { Button } from '../kit/Button.tsx'
import { Rise } from '../motion/kit.tsx'
import { ImageViewer, useMorphSource, type MorphSource } from '../motion/ImageMorph.tsx'
import { PATCHED_NATIVE } from '../native/local-build.ts'
import { usePaneAccess } from '../state.ts'
import { openTabFromPane } from '../tabs/open.ts'
import { osLabels } from '../platform/os.ts'
import { actOnThreadFile } from './threadFiles.ts'
import { loadFull, reference, ThreadImage, useThreadImage } from './ThreadImage.tsx'
import { imageSize } from './images.tsx'
import { useImageFiles } from './imageFiles.ts'
import { useAssetSource } from './assetSource.ts'
import { useFresh } from './motion.tsx'
import { useTranscriptFocusRestoration } from './Window.tsx'
import { alpha, muted } from './kit.tsx'
import { T } from './glyphs.ts'
import { GALLERY_TILE, stepViewable } from './imageGallery.ts'

export type GalleryImage = { source: string; alt: string; at?: string }

/** What a ready tile hands the viewer: the picture to show (original once loaded), its name, its tab source. */
type TileData = { src: string; label: string; tabSource: string }

export function ImageGallery({ threadId, images }: { threadId: string | null; images: GalleryImage[] }) {
  const renderer = useGpuixRequired()
  const pane = usePaneAccess()
  const restoreFocus = useTranscriptFocusRestoration()
  const [open, setOpen] = useState<{ index: number; from: MorphSource | null } | null>(null)
  const [data, setData] = useState<(TileData | null)[]>([])
  const nodes = useRef<(PublicInstance | null)[]>([])
  const sources = useRef<(() => MorphSource | null)[]>([])
  const onData = useCallback((index: number, next: TileData | null) => {
    setData(prev => {
      const old = prev[index] ?? null
      if (old === next || (old && next && old.src === next.src && old.label === next.label && old.tabSource === next.tabSource)) return prev
      const copy = [...prev]
      copy[index] = next
      return copy
    })
  }, [])
  const registerNode = useCallback((index: number, node: PublicInstance | null) => { nodes.current[index] = node }, [])
  const registerSource = useCallback((index: number, source: () => MorphSource | null) => { sources.current[index] = source }, [])
  const openTile = useCallback((index: number, pointer: boolean) => {
    setOpen({ index, from: pointer ? sources.current[index]?.() ?? null : null })
  }, [])
  // The tiles the viewer can step through: the ones that loaded. Loading and failed tiles keep their cards.
  const viewable = images.map((_, i) => i).filter(i => data[i])
  const step = (direction: 1 | -1) => setOpen(cur => (cur ? { ...cur, index: stepViewable(viewable, cur.index, direction) } : cur))
  const current = open ? data[open.index] : null
  // The shown tile hides while its picture morphs in the preview, as a lone image's does.
  const away = open && open.from && PATCHED_NATIVE && !REDUCED_MOTION ? open.index : -1
  return <>
    <div testId="image-gallery" style={{ display: 'flex', flexWrap: 'wrap', gap: GALLERY_TILE.gap, marginTop: 12, marginBottom: 12 }}>
      {images.map((image, index) => <GalleryTile key={`${index}:${image.source}`} threadId={threadId} image={image} index={index}
        away={index === away} viewerOpen={open?.index === index} onOpen={openTile} onData={onData} registerNode={registerNode} registerSource={registerSource} />)}
    </div>
    {open && current && <ImageViewer testId="image-lightbox" src={current.src} label={current.label} from={open.from}
      source={() => sources.current[open.index]?.() ?? null}
      finalFocus={() => {
        const node = nodes.current[open.index]
        if (node) { if (restoreFocus) restoreFocus(node.id); else renderer.focusElement?.(node.id) }
      }}
      onClose={() => setOpen(null)}
      onOpenInTab={() => openTabFromPane(pane.id, { kind: 'image', source: current.tabSource, label: current.label })}
      gallery={{ index: Math.max(0, viewable.indexOf(open.index)), count: viewable.length, onPrevious: () => step(-1), onNext: () => step(1) }} />}
  </>
}

type TileProps = {
  threadId: string | null
  image: GalleryImage
  index: number
  away: boolean
  viewerOpen: boolean
  onOpen: (index: number, pointer: boolean) => void
  onData: (index: number, data: TileData | null) => void
  registerNode: (index: number, node: PublicInstance | null) => void
  registerSource: (index: number, source: () => MorphSource | null) => void
}

/** One tile, branched the way `ThreadImage` branches: daemon-loaded, stored asset, or direct. */
function GalleryTile(props: TileProps) {
  const { threadId, image, index } = props
  const label = image.alt || 'Agent image'
  // Callers group only eligible images; a video keeps its own card if one ever slips through.
  if (videoReference(image.source) || audioReference(image.source)) return <ThreadImage threadId={threadId} source={image.source} alt={image.alt} at={image.at} />
  const target = imageSource(reference(image.source))
  if (!target) return <TileCard index={index} label={label} reason="This image source cannot be shown." />
  if (target.kind === 'asset') return <AssetTile {...props} path={target.value} label={label} />
  if (target.kind === 'local') return <LocalTile {...props} label={label} />
  return <ReadyTile {...props} source={reference(image.source)} label={label} />
}

function LocalTile(props: TileProps & { label: string }) {
  const { threadId, image, index, label } = props
  const loaded = useThreadImage(threadId, image.source)
  if (loaded.image) return <ReadyTile {...props} source={loaded.image.source} tabSource={image.source} loadFull={threadId ? () => loadFull(threadId, image.source) : undefined} />
  if (!loaded.failure) return <TileCard index={index} label={label} loading />
  // Retry helps only when the file may still appear or the connection failed (as in `ThreadImage`).
  const retryable = loaded.failure.status === 404 || loaded.failure.status === 0 || loaded.failure.status >= 500
  return <TileCard index={index} label={label} reason={loaded.failure.reason} onRetry={retryable ? loaded.retry : undefined}
    onReveal={threadId ? () => void actOnThreadFile(threadId, image.source, 'reveal') : undefined} />
}

function AssetTile(props: TileProps & { path: string; label: string }) {
  const { index, label } = props
  const image = useAssetSource(props.path)
  if (image.source) return <ReadyTile {...props} source={image.source} loadFull={image.loadFull} />
  return <TileCard index={index} label={label} loading={!image.failed} reason={image.failed ? 'This image could not be loaded. Try again when its machine is reachable.' : undefined} />
}

/** A loaded tile: the picture cropped to the fixed box, opening the viewer like a lone image does. */
function ReadyTile({ index, source, tabSource, label, image, away, viewerOpen, loadFull: fetchFull, onOpen, onData, registerNode, registerSource }: TileProps & { source: string; tabSource?: string; label: string; loadFull?: () => Promise<string | null> }) {
  const t = useTheme()
  const fresh = useFresh(image.at)
  // The fresh blur resolves once the bitmap decodes, as a lone image's does.
  const [decoded, setDecoded] = useState(!fresh)
  useEffect(() => { if (decoded) return; const id = setTimeout(() => setDecoded(true), 1500); return () => clearTimeout(id) }, [decoded])
  const morph = useMorphSource({ radius: 12, fit: 'cover' })
  useEffect(() => { registerSource(index, morph.source) })
  const size = useMemo(() => imageSize(source), [source])
  const src = imageSource(source)?.value ?? null
  // Painted from a file at most twice the tile wide; the viewer opens the original (`imageFiles.ts`).
  const files = useImageFiles(src, GALLERY_TILE.width * 2, size?.width ?? null)
  const [fullSrc, setFullSrc] = useState<string | null>(null)
  useEffect(() => {
    if (!viewerOpen || !fetchFull || fullSrc) return
    let alive = true
    void fetchFull().then(full => { if (alive && full) setFullSrc(full) })
    return () => { alive = false }
  }, [viewerOpen, fetchFull, fullSrc])
  useEffect(() => {
    onData(index, src ? { src: fullSrc ?? files?.full ?? src, label, tabSource: tabSource ?? source } : null)
  }, [index, src, fullSrc, files?.full, label, tabSource, source, onData])
  const outline = alpha(t.variant === 'dark' ? '#ffffff' : '#000000', 0.1)
  if (!src) return <TileCard index={index} label={label} reason="This image source cannot be shown. Open the file to view it." />
  return <Rise kind="image" play={fresh} hold={!decoded} style={{ flexShrink: 0 }}>
    <div
      ref={node => { morph.node.current = node; registerNode(index, node) }}
      testId={`gallery-tile-${index}`}
      tabIndex={0}
      role="button"
      aria-label={`Preview ${label}`}
      onClick={() => onOpen(index, true)}
      onKeyDown={event => { if (event.key === 'enter' || event.key === 'space') onOpen(index, false) }}
      style={{ display: 'flex', width: GALLERY_TILE.width, height: GALLERY_TILE.height, cursor: 'pointer', focusVisible: { outlineWidth: 2, outlineColor: t.link, outlineOffset: 2 }, flexShrink: 0, borderRadius: 12, backgroundColor: alpha(t.variant === 'dark' ? '#ffffff' : '#000000', 0.04), opacity: away ? 0 : 1 }}
    >
      {files && <img src={files.inline} alt={label} objectFit="cover" onLoad={decoded ? undefined : () => setDecoded(true)}
        style={{ width: GALLERY_TILE.width, height: GALLERY_TILE.height, borderRadius: 12, borderWidth: 1, borderColor: outline, pointerEvents: 'none' }} />}
    </div>
  </Rise>
}

/** A tile's slot while it loads, or why it cannot show: `ImageCard`'s content at tile size, so the strip holds still. */
function TileCard({ index, label, reason, loading = false, onRetry, onReveal }: { index: number; label: string; reason?: string; loading?: boolean; onRetry?: () => void; onReveal?: () => void }) {
  const t = useTheme()
  return <div testId={loading ? `gallery-tile-${index}-loading` : `gallery-tile-${index}-failed`}
    style={{ display: 'flex', flexDirection: 'column', gap: 6, width: GALLERY_TILE.width, height: GALLERY_TILE.height, flexShrink: 0, padding: 10, borderRadius: 12, borderWidth: 1, borderColor: t.borderLight, backgroundColor: t.codeSurface, overflow: 'hidden' }}>
    <div style={{ display: 'flex', alignItems: 'center', gap: 6, minWidth: 0 }}>
      <Icon source={T.eye} size={13} color={muted(t)} />
      <Label color={t.text} size={12} weight={500} truncate style={{ flexShrink: 1 }}>{label}</Label>
    </div>
    <div style={{ display: 'flex', flexGrow: 1, minHeight: 0, overflow: 'hidden' }}>
      {loading ? <Working size={11} lineHeight={14} label="Loading image" /> : <Label color={muted(t)} size={11} lineHeight={14}>{reason ?? ''}</Label>}
    </div>
    {(onRetry || onReveal) && <div style={{ display: 'flex', gap: 6 }}>
      {onRetry && <Button size="sm" testId={`gallery-tile-${index}-retry`} onClick={onRetry}>Retry</Button>}
      {onReveal && <Button variant="ghost" size="sm" testId={`gallery-tile-${index}-reveal`} onClick={onReveal}>{osLabels().reveal.replace('Reveal', 'Show')}</Button>}
    </div>}
  </div>
}
