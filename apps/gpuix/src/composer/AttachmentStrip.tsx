import { useState } from 'react'
import { Icon } from '../icons.tsx'
import { N } from '../nav/glyphs.ts'
import { useNativeWindowSize } from '../native/layout-hooks.ts'
import { useAssetSource } from '../transcript/assetSource.ts'
import { Label, useTheme } from '../ui.tsx'
import { splitAttachmentName } from './attachmentName.ts'
import { G } from './glyphs.ts'
import { pasteInk } from './token-icons.ts'

const SIDE = 48, GAP = 6
const extent = (count: number) => count * (SIDE + GAP) - GAP

type AttachmentSquare = {
  label: string
  name: string
  image?: string
  assetPath?: string
  open?: () => void
  remove?: () => void
}

function StoredThumbnail({ path }: { path: string }) {
  const { source } = useAssetSource(path)
  const t = useTheme()
  return source ? <Thumbnail src={source} /> : <Icon source={G.image} color={t.textSecondary} size={18} />
}

function Thumbnail({ src }: { src: string }) {
  return <img src={src} objectFit="cover" style={{ width: SIDE - 2, height: SIDE - 2, borderRadius: 9, pointerEvents: 'none' }} />
}

/** A file name in a narrow place: the stem truncates, the extension stays whole. */
export function AttachmentName({ name, color, size, lineHeight, weight, maxWidth }: {
  name: string
  color: string
  size: number
  lineHeight?: number
  weight?: number
  maxWidth?: number
}) {
  const { stem, extension } = splitAttachmentName(name)
  if (!extension) {
    return <Label color={color} size={size} lineHeight={lineHeight} weight={weight} truncate style={{ maxWidth }}>{name}</Label>
  }
  return (
    <div style={{ display: 'flex', alignItems: 'baseline', minWidth: 0, maxWidth }}>
      <Label color={color} size={size} lineHeight={lineHeight} weight={weight} truncate style={{ minWidth: 0 }}>{stem}</Label>
      <Label color={color} size={size} lineHeight={lineHeight} weight={weight} style={{ flexShrink: 0 }}>{extension}</Label>
    </div>
  )
}

function Square({ item }: { item: AttachmentSquare }) {
  const t = useTheme()
  const [hover, setHover] = useState(false)
  const paste = item.label.startsWith('pasted')
  const caption = paste ? item.label.replace('pasted', 'Paste ') : item.name
  return (
    <div style={{ position: 'relative', width: SIDE, height: SIDE, flexShrink: 0 }}
      onMouseEnter={item.remove ? () => setHover(true) : undefined} onMouseLeave={item.remove ? () => setHover(false) : undefined}>
      <div testId={'square-' + item.label} role={item.open ? 'button' : undefined} tabIndex={item.open ? 0 : -1}
        aria-label={'@' + item.label + ' · ' + item.name} onClick={item.open}
        onKeyDown={event => { if (event.key === 'enter' || event.key === 'space') item.open?.() }}
        style={{ width: SIDE, height: SIDE, flexShrink: 0, display: 'flex', flexDirection: 'column', alignItems: 'center', justifyContent: 'center', gap: 3,
          borderRadius: 10, borderWidth: 1, borderColor: t.borderLight, backgroundColor: t.buttonSecondary, overflow: 'hidden',
          ...(item.open ? { cursor: 'pointer', hover: { backgroundColor: t.buttonSecondaryHover, borderColor: t.textTertiary } } : {}) }}>
        {item.assetPath ? <StoredThumbnail path={item.assetPath} /> : item.image ? <Thumbnail src={item.image} /> : <>
          <Icon source={G.file} color={paste ? pasteInk(t) : t.textSecondary} size={17} />
          {paste
            ? <Label size={10} lineHeight={13} weight={500} color={t.textSecondary} truncate style={{ maxWidth: 46 }}>{caption}</Label>
            : <AttachmentName name={caption} size={10} lineHeight={13} weight={500} color={t.textSecondary} maxWidth={46} />}
        </>}
      </div>
      {hover && item.remove && <div role="button" tabIndex={0} testId={'remove-attachment-' + item.label}
        aria-label={'Remove @' + item.label} onClick={item.remove}
        onKeyDown={event => { if (event.key === 'enter' || event.key === 'space') item.remove?.() }}
        style={{ position: 'absolute', top: 1, right: 1, width: 18, height: 18, borderRadius: 9, cursor: 'pointer',
          display: 'flex', alignItems: 'center', justifyContent: 'center', backgroundColor: t.text }}>
        <Icon source={G.x} size={12} color={t.surface} style={{ pointerEvents: 'none' }} />
      </div>}
    </div>
  )
}

/** Share the same compact row and ordering between the draft and its sent bubble. */
export function AttachmentStrip({ items, sent = false }: { items: AttachmentSquare[]; sent?: boolean }) {
  const t = useTheme()
  const [expanded, setExpanded] = useState(false)
  const { width } = useNativeWindowSize()
  const limit = width < 420 ? 2 : 4
  const overflow = items.length > limit
  // An explicit height lets the native layout reserve the rows before measuring the message below.
  const columns = width < 320 ? 2 : width < 480 ? 3 : 5
  const rows = Math.min(3, Math.ceil(items.length / columns))
  return (
    <div style={{ display: 'flex', alignItems: 'flex-start', gap: GAP, marginBottom: 8, maxWidth: '100%' }}>
      <div style={{ display: 'flex', flexWrap: 'wrap', gap: GAP, flexShrink: 1, minWidth: 0, justifyContent: sent ? 'flex-end' : 'flex-start',
        ...(expanded && overflow ? { maxWidth: extent(columns), height: extent(rows), overflowY: 'scroll' } : {}) }}>
        {items.slice(0, expanded ? items.length : limit).map(item => <Square key={item.label} item={item} />)}
      </div>
      {overflow && <div testId={sent ? 'sent-attachments-more' : 'draft-attachments-more'} role="button" tabIndex={0}
        aria-label={expanded ? 'Collapse attachments' : 'Show ' + (items.length - limit) + ' more attachments'}
        aria-expanded={expanded} onClick={() => setExpanded(value => !value)}
        onKeyDown={event => { if (event.key === 'enter' || event.key === 'space') setExpanded(value => !value) }}
        style={{ width: SIDE, height: SIDE, flexShrink: 0, borderRadius: 10, cursor: 'pointer', display: 'flex',
          alignItems: 'center', justifyContent: 'center', backgroundColor: t.buttonSecondary, borderWidth: 1,
          borderColor: t.borderLight, hover: { backgroundColor: t.buttonSecondaryHover, borderColor: t.textTertiary } }}>
        {expanded ? <Icon source={N.arrowUp} size={16} color={t.textSecondary} />
          : <Label size={14} weight={500} color={t.textSecondary}>{'+' + (items.length - limit)}</Label>}
      </div>}
    </div>
  )
}
