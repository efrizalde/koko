// Markdown of an issue or a pull request (descriptions, comments, review comments) with its images drawn. `githubSegments`
// splits the images out; text pieces render as before (native Markdown, or a worker-parsed document for long descriptions),
// and each image is a reply image (`ResponseImage`: sized from its header, click to open, Open in tab) loaded by
// `useGithubImage`. An image that cannot load shows its caption and why, never its HTML. `GithubImages` says which issue or
// pull request the images belong to.
import { createContext, memo, useContext, useMemo, type ReactNode } from 'react'
import type { MarkdownProps } from '@gpuix/react'
import { collectReferenceDefinitions, FencedMarkdown, TableImageProvider, referenceDefinitionText } from '../../transcript/markdown.tsx'
import { ResponseImage } from '../../transcript/images.tsx'
import { ImageCard } from '../../transcript/ThreadImage.tsx'
import { ThreadVideo } from '../../transcript/ThreadVideo.tsx'
import { column } from '../../usage/controls.tsx'
import { useBoxWidth } from '../../usage/useBoxWidth.ts'
import { openUrl } from '../PrStates.tsx'
import { formatForgeMarkdown } from './forgeFormat.ts'
import { loadable, useGithubImage, type GithubImageContext } from './githubImage.ts'
import { githubSegments } from './segments.ts'

/** The widest and tallest an image is drawn; larger ones open full size on a click. */
const IMAGE_WIDTH = 480
const IMAGE_HEIGHT = 560
/** The margin native Markdown keeps between blocks (`transcript/markdown.tsx`). */
const BLOCK_GAP = 10

const Context = createContext<GithubImageContext | null>(null)

/** The issue or pull request whose Markdown is drawn inside. */
export function GithubImages({ value, children }: { value: GithubImageContext; children: ReactNode }) {
  const stable = useMemo(() => value, [value.projectId, value.number, value.repo, value.url])
  return <Context.Provider value={stable}>{children}</Context.Provider>
}

/** `room`: the width of the column the image sits in (0 until measured), so a wide image shrinks to a narrow column. */
export function GithubImage({
  source,
  alt,
  href,
  width,
  height,
  widthPercent,
  align,
  compact,
  maxHeight = IMAGE_HEIGHT,
  room = 0,
}: {
  source: string
  alt: string
  href?: string
  width?: number
  height?: number
  widthPercent?: number
  align?: 'left' | 'center' | 'right'
  compact?: boolean
  maxHeight?: number
  room?: number
}) {
  const context = useContext(Context)
  const label = alt || 'Image'
  const image = useGithubImage(context, source)
  const percentPx = widthPercent && room > 0 ? Math.max(24, Math.round((room * widthPercent) / 100)) : undefined
  const cappedW = Math.min(IMAGE_WIDTH, width ?? percentPx ?? IMAGE_WIDTH, room > 0 ? room : IMAGE_WIDTH)
  const cappedH = Math.min(maxHeight, height ?? maxHeight)
  let inner: ReactNode
  if (!loadable(source)) inner = <ImageCard testId="github-image" label={label} reason="This image source cannot be shown." />
  else if (image.image) inner = <ResponseImage compact={compact} source={image.image.source} label={label} maxWidth={cappedW} maxHeight={cappedH} />
  else if (!image.failure) inner = <ImageCard testId="github-image" label={label} loading />
  else {
    const retryable = image.failure.status !== 413 && image.failure.status !== 415 && image.failure.status !== -1
    inner = <ImageCard testId="github-image" label={label} reason={image.failure.reason} onRetry={retryable ? image.retry : undefined} />
  }
  const wrapped = href && /^https?:\/\//i.test(href)
    ? <div
        role="link"
        tabIndex={0}
        aria-label={alt ? `${alt} (${href})` : href}
        onClick={() => openUrl(href)}
        onKeyDown={e => {
          const k = e.key?.toLowerCase()
          if (k === 'enter' || k === 'space' || e.key === ' ') {
            e.preventDefault?.()
            openUrl(href)
          }
        }}
        style={{ cursor: 'pointer', display: 'flex' }}
      >
        {inner}
      </div>
    : inner
  if (!align || align === 'left') return wrapped
  return <div style={{ display: 'flex', alignSelf: 'stretch', justifyContent: align === 'center' ? 'center' : 'flex-end' }}>{wrapped}</div>
}

/**
 * `source` drawn with its multi-forge normalization, images, badge rows, videos, and FencedMarkdown blocks.
 * `document`: a long description, parsed off the render path (`DocumentMarkdown`). `hardBreaks`: preserve single
 * line breaks in review/issue comments. `ref` reaches the first text piece.
 */
export const GithubMarkdown = memo(function GithubMarkdown({
  source,
  document = false,
  hardBreaks = false,
  ref,
  ...props
}: Omit<MarkdownProps, 'source'> & { source: string; document?: boolean; hardBreaks?: boolean; ref?: unknown }) {
  const context = useContext(Context)
  const normalized = useMemo(() => formatForgeMarkdown(source, { url: context?.url, hardBreaks }), [source, context?.url, hardBreaks])
  const segments = useMemo(() => githubSegments(normalized), [normalized])
  // The whole description's reference definitions ride into each text piece, across the media split out of it.
  const definitions = useMemo(() => referenceDefinitionText(collectReferenceDefinitions(normalized).values()), [normalized])
  const first = segments.findIndex(segment => segment.kind === 'text')
  const text = (key: string | number, value: string, index: number) => {
    const own = index === first && ref ? { ref } : {}
    return <TableImageProvider key={key} value={GithubImage}>
      <FencedMarkdown document={document} {...props} {...own} source={value} definitions={definitions} />
    </TableImageProvider>
  }
  const [box, room] = useBoxWidth()
  if (segments.length === 1 && segments[0]!.kind === 'text') return text('text', segments[0]!.text, 0)
  return <div ref={box} testId="github-markdown" style={{ ...column, gap: BLOCK_GAP, alignItems: 'flex-start', alignSelf: 'stretch', minWidth: 0 }}>
    {segments.map((segment, i) => segment.kind === 'text'
      ? <div key={i} style={{ ...column, alignSelf: 'stretch' }}>{text(i, segment.text, i)}</div>
      : segment.kind === 'video'
      ? <ThreadVideo key={i} threadId={null} source={segment.source} alt={segment.alt} poster={segment.poster} isVideo />
      : segment.kind === 'badges'
      ? <div key={i} testId="github-badges" style={{ display: 'flex', flexDirection: 'row', flexWrap: 'wrap', gap: 6, alignItems: 'center', minWidth: 0 }}>
          {segment.items.map((item, j) => (
            <GithubImage key={j} source={item.source} alt={item.alt} href={item.href} maxHeight={28} {...(item.width ? { width: item.width } : {})} {...(item.height ? { height: item.height } : {})} room={room} />
          ))}
        </div>
      : <GithubImage key={i} source={segment.source} alt={segment.alt} href={segment.href} align={segment.align} widthPercent={segment.widthPercent} {...(segment.width ? { width: segment.width } : {})} {...(segment.height ? { height: segment.height } : {})} room={room} />)}
  </div>
})
