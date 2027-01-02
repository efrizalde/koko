import { useEffect, useId, useMemo, useState, useSyncExternalStore } from 'react'
import { formatBytes } from '../../../../packages/koko-client/src/textPreview.ts'
import { Button } from '../kit/Button.tsx'
import { Icon } from '../icons.tsx'
import { Label, useTheme } from '../ui.tsx'
import { pasteInk } from './token-icons.ts'
import { G } from './glyphs.ts'
import { pasteLineCount, pastePreview, type LargePaste } from './largePaste.ts'
import {
  claimPasteSpoken,
  deliverPasteSpoken,
  finishPasteSpoken,
  mountPasteSpoken,
  pasteSpokenHead,
  releasePasteSpoken,
  subscribePasteSpoken,
} from './pasteNoticeSpoken.ts'

/**
 * The one spoken source for large-paste results, mounted with the composer
 * whether a notice is showing or not. Each queued line clears first, then
 * lands, so a repeat speaks again. Leaving before a line lands hands it to
 * the remaining or returning composer; leaving after it lands never repeats it.
 */
export function PasteNoticeAnnouncer({ identity }: { identity: string }) {
  const owner = useId()
  const head = useSyncExternalStore(subscribePasteSpoken, () => pasteSpokenHead(identity))
  const [shown, setShown] = useState('')
  useEffect(() => mountPasteSpoken(owner, identity), [owner, identity])
  useEffect(() => {
    if (!head || !claimPasteSpoken(head.id, owner)) return
    setShown('')
    const land = setTimeout(() => {
      setShown(head.line)
      deliverPasteSpoken(head.id, owner)
    }, 50)
    const done = setTimeout(() => finishPasteSpoken(head.id, owner), 150)
    return () => {
      clearTimeout(land)
      clearTimeout(done)
      releasePasteSpoken(head.id, owner)
    }
  }, [head?.id, head?.line, head?.claimedBy, owner])
  return (
    <div testId="paste-notice-announcer" role="status" aria-live="polite" aria-label={shown}
      style={{ position: 'absolute', left: 0, top: 0, width: 1, height: 1, opacity: 0, pointerEvents: 'none' }} />
  )
}

export function PasteNotice({ paste, name, token, onPreview, onInline, onKeep, onRemove }: {
  paste: LargePaste
  name: string
  token: string
  onPreview?: () => void
  onInline: () => void
  onKeep: () => void
  onRemove: () => void
}) {
  const t = useTheme()
  const { preview, lines } = useMemo(() => ({
    preview: pastePreview(paste.text, 1),
    lines: pasteLineCount(paste.text),
  }), [paste.text])
  return (
    <div testId="paste-notice" style={{ display: 'flex', alignItems: 'center', flexWrap: 'wrap', flexShrink: 0, gap: 6, marginBottom: 8, padding: 6, paddingLeft: 10, borderRadius: 12, borderWidth: 1, borderColor: t.borderLight }}>
      <div testId={`attachment-${token.slice(1)}`} role="button" tabIndex={onPreview ? 0 : -1} aria-label={`Edit ${name}`}
        onClick={onPreview} onKeyDown={e => { if (e.key === 'enter' || e.key === 'space') onPreview?.() }}
        style={{ display: 'flex', alignItems: 'center', gap: 8, flexGrow: 1, flexShrink: 1, minWidth: 144, cursor: onPreview ? 'pointer' : 'default' }}>
        <Icon source={G.file} size={16} color={pasteInk(t)} />
        <div style={{ display: 'flex', flexDirection: 'column', flexShrink: 1, minWidth: 0, gap: 2 }}>
          <div style={{ display: 'flex', alignItems: 'center', gap: 8 }}>
            <Label size={12} weight={500} color={t.text}>{token}</Label>
            <Label size={11} color={t.textSecondary} truncate>{`${lines} ${lines === 1 ? 'line' : 'lines'} · ${formatBytes(paste.bytes)}`}</Label>
          </div>
          {!!preview && <div testId="paste-preview" style={{ display: 'flex', minWidth: 0, maxWidth: 320 }}>
            <Label size={12} color={t.textSecondary} truncate>{preview}</Label>
          </div>}
        </div>
      </div>
      <div style={{ display: 'flex', alignItems: 'center', gap: 4 }}>
        <Button variant="ghost" size="sm" testId="paste-edit" icon={G.pencil} motion="edit" onClick={onPreview} disabled={!onPreview}>Edit</Button>
        <Button variant="ghost" size="sm" testId="paste-inline" onClick={onInline}>Paste inline</Button>
        <Button variant="ghost" size="sm" testId="paste-keep" onClick={onKeep}>Keep file</Button>
        <Button variant="ghost" size="sm" label="Remove pasted text" testId={`remove-attachment-${token.slice(1)}`} onClick={onRemove}><Icon source={G.x} size={14} color={t.textSecondary} /></Button>
      </div>
    </div>
  )
}
