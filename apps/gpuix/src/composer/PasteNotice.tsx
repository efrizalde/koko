import { formatBytes } from '../../../../packages/koko-client/src/textPreview.ts'
import { Button } from '../kit/Button.tsx'
import { Icon } from '../icons.tsx'
import { Label, useTheme } from '../ui.tsx'
import { pasteInk } from './token-icons.ts'
import { G } from './glyphs.ts'
import { pastePreview, type LargePaste } from './largePaste.ts'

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
  const preview = pastePreview(paste.text)
  return (
    <div testId="paste-notice" style={{ display: 'flex', alignItems: 'center', flexWrap: 'wrap', flexShrink: 0, gap: 4, marginBottom: 4 }}>
      <div testId={`attachment-${token.slice(1)}`} role="button" tabIndex={onPreview ? 0 : -1} aria-label={`Preview ${name}`}
        onClick={onPreview} onKeyDown={e => { if (e.key === 'enter' || e.key === 'space') onPreview?.() }}
        style={{ display: 'flex', alignItems: 'center', gap: 6, flexShrink: 1, minWidth: 110, cursor: onPreview ? 'pointer' : 'default' }}>
        <Icon source={G.file} size={14} color={pasteInk(t)} />
        <Label size={12} weight={500} color={t.text}>{token}</Label>
        <Label size={12} color={t.textSecondary}>{formatBytes(paste.bytes)}</Label>
      </div>
      {preview ? <div testId="paste-preview" style={{ display: 'flex', flexShrink: 1, minWidth: 0, maxWidth: 360 }}>
        <Label size={12} color={t.textSecondary} truncate>{preview}</Label>
      </div> : null}
      <div style={{ display: 'flex', alignItems: 'center', gap: 4 }}>
        <Button variant="ghost" size="sm" testId="paste-inline" onClick={onInline}>Paste inline</Button>
        <Button variant="ghost" size="sm" testId="paste-keep" onClick={onKeep}>Keep file</Button>
        <Button variant="ghost" size="sm" label="Remove pasted text" testId={`remove-attachment-${token.slice(1)}`} onClick={onRemove}><Icon source={G.x} size={14} color={t.textSecondary} /></Button>
      </div>
    </div>
  )
}
