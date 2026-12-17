import { useState } from 'react'
import { Icon } from '../icons.tsx'
import { Button } from '../kit/Button.tsx'
import { useNativeWindowSize } from '../native/layout-hooks.ts'
import { useAssetSource } from '../transcript/assetSource.ts'
import { Label, useTheme } from '../ui.tsx'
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
}

function StoredThumbnail({ path }: { path: string }) {
  const { source } = useAssetSource(path)
  const t = useTheme()
  return source ? <Thumbnail src={source} /> : <Icon source={G.image} color={t.textSecondary} size={18} />
}

function Thumbnail({ src }: { src: string }) {
  return <img src={src} objectFit="cover" style={{ width: SIDE - 2, height: SIDE - 2, borderRadius: 9, pointerEvents: 'none' }} />
}

function Square({ item }: { item: AttachmentSquare }) {
  const t = useTheme()
  const paste = item.label.startsWith('pasted')
  const caption = paste ? item.label.replace('pasted', 'Paste ') : item.name
  return (
    <div testId={'square-' + item.label} role={item.open ? 'button' : undefined} tabIndex={item.open ? 0 : -1}
      aria-label={'@' + item.label + ' · ' + item.name} onClick={item.open}
      onKeyDown={event => { if (event.key === 'enter' || event.key === 'space') item.open?.() }}
      style={{ width: SIDE, height: SIDE, flexShrink: 0, display: 'flex', flexDirection: 'column', alignItems: 'center', justifyContent: 'center', gap: 3,
        borderRadius: 10, borderWidth: 1, borderColor: t.borderLight, backgroundColor: t.buttonSecondary, overflow: 'hidden',
        ...(item.open ? { cursor: 'pointer', hover: { backgroundColor: t.buttonSecondaryHover, borderColor: t.textTertiary } } : {}) }}>
      {item.assetPath ? <StoredThumbnail path={item.assetPath} /> : item.image ? <Thumbnail src={item.image} /> : <>
        <Icon source={G.file} color={paste ? pasteInk(t) : t.textSecondary} size={17} />
        <Label size={10} lineHeight={13} weight={500} color={t.textSecondary} truncate style={{ maxWidth: 42 }}>{caption}</Label>
      </>}
    </div>
  )
}

/** Share the same compact row and ordering between the draft and its sent bubble. */
export function AttachmentStrip({ items, sent = false }: { items: AttachmentSquare[]; sent?: boolean }) {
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
      {overflow && <div style={{ flexShrink: 0, marginTop: 12 }}>
        <Button testId={sent ? 'sent-attachments-more' : 'draft-attachments-more'} variant="ghost" size="sm" onClick={() => setExpanded(value => !value)}>
          {expanded ? 'Show less' : 'Show more (' + (items.length - limit) + ')'}
        </Button>
      </div>}
    </div>
  )
}
